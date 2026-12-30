import { runtimeReports } from '@velaros-ai/velaros'
import type {
  ActExecutionFailure,
  ActExecutionSummary,
  ActInvocationSummary,
  ActTurnTrace,
} from '@velaros-ai/velaros/contracts'
import {
  isEmpty,
  isNull,
  isString,
  isPlainObject,
  isFiniteNumber,
  toNullable,
} from '@velaros-ai/velaros/core'
import {
  type Nullable,
  type ConversationScriptKind,
  type ConversationScriptProjection,
  ConversationScriptSourceMaxChars,
  type ConversationSessionEvent,
  ConversationScriptPreviewLimits as scriptPreview,
} from '../contracts/ConversationContracts.js'

type ProgramEvent = Extract<ConversationSessionEvent, { type: 'program' }>

function scriptLanguage(language: unknown): ConversationScriptProjection['language'] {
  if (language === 'bash' || language === 'sh' || language === 'shell') return 'shell'
  if (language === 'python' || language === 'node') return language
  return undefined
}

interface ScriptCard {
  projection: ConversationScriptProjection
  /** program 事件的有界源码预览；多留一个字符用于判断截断。 */
  body: string
  /** 上次发出的内容指纹，内容不变不重复发。 */
  delivered: string
}

/**
 * 一次运行里脚本卡的账。program 事件在模型写 execute 或 observe 声明时建卡、收源码。execute 卡由回合追踪的
 * 执行摘要按「本回合第几段 execute」对上，补上状态、调用与失败原因；observe 卡由追踪的观察摘要补上：登记的
 * 那一回合给出登记结果，之后每个回合给出喂进那一帧的观察运行，卡上换成最近一次运行的调用与结局。协议没通过
 * 的回合撤掉它写的卡；运行收尾时仍没有结局的卡不会再有消息，按取消收掉。每张卡只在内容变化时发出。
 */
export class ConversationScriptBoard {
  private readonly cards = new Map<string, ScriptCard>()
  /** 每个回合按出现顺序排的 execute 卡片 id，第 n 张对应这一回合执行摘要的 position n。 */
  private readonly turns = new Map<string, string[]>()
  /** 追踪可能早于 program 事件到达；迟到的源码事件认领同一执行位置的已有卡。 */
  private readonly programCards = new Map<string, string>()
  private readonly programPositions = new Map<string, number>()
  /** 每个回合的 observe 卡片 id：一份响应最多登记一次观察。 */
  private readonly observations = new Map<string, string>()
  /** 登记上的最近一张观察卡：之后回合的观察运行都记在它上面；这次运行里还没登记过时没有。 */
  private watching?: { sequence: number; card?: string }
  /**
   * 每个回合的观察运行记在哪张卡上：第一次读到这一回合时定下。同一回合的追踪会重读（执行期间定时重读、
   * 下一回合开始时、收尾时），那时 watching 可能已换成这一回合新登记的卡，运行结果不能跟着记过去。
   */
  private readonly runTargets = new Map<string, string | undefined>()
  /** 每段执行对应的卡片：子 Agent 线程挂在派发它的那张卡后面。 */
  private readonly executionCards = new Map<string, string>()
  /** 只撤回同一运行中明确被 sourceRef + edits 替代的未执行草稿；不按标题或相邻位置猜。 */
  private readonly drafts = new Map<string, string>()
  private readonly replaced = new Set<string>()

  public constructor(
    private readonly emit: (projection: ConversationScriptProjection) => void,
    private readonly options: { showScriptLanguage?: boolean; now?: () => number } = {}
  ) {}

  /** start 建卡（编写中）；delta 只累积不发；end 转为待调度并带上完整源码。 */
  public program(turnId: string, event: ProgramEvent): void {
    if (
      event.kind !== 'execute' &&
      event.kind !== 'observe' &&
      (event.kind !== 'shell' || !this.options.showScriptLanguage) &&
      event.kind !== 'blobs'
    )
      return
    const programId = `conversation:script:${event.runId}:${turnId}:${event.index}`
    let id = this.programCards.get(programId) ?? programId
    if (event.phase === 'start') {
      if (event.kind === 'execute' || event.kind === 'shell') {
        const position = this.programPositions.get(turnId) ?? 0
        const executions = this.turns.get(turnId) ?? []
        id = executions[position] ?? programId
        executions[position] = id
        this.turns.set(turnId, executions)
        this.programCards.set(programId, id)
        this.programPositions.set(turnId, position + 1)
      }
      if (event.kind === 'observe') this.observations.set(turnId, id)
      if (this.cards.get(id)?.projection.status === 'discarded') return
      if (!this.cards.has(id))
        this.open(
          id,
          event.kind === 'shell' ? 'execute' : event.kind,
          event.runId,
          turnId,
          'writing'
        )
      if (this.options.showScriptLanguage) {
        const language = scriptLanguage(
          event.kind === 'shell' ? 'shell' : 'language' in event ? event.language : undefined
        )
        if (language) this.cards.get(id)!.projection.language = language
      }
      if (event.kind === 'blobs' && 'blobName' in event && isString(event.blobName))
        this.cards.get(id)!.projection.blobName = event.blobName
      this.publish(id)
      return
    }
    const card = this.cards.get(id)
    if (!card || card.projection.repairNote || card.projection.status === 'discarded') return
    if (event.phase === 'delta') {
      // 完整原文由运行时追踪持有，展示账本不再保留无限增长的副本。
      const remaining = ConversationScriptSourceMaxChars + 1 - card.body.length
      if (remaining > 0) card.body += event.text.slice(0, remaining)
      return
    }
    this.update(id, {
      status:
        card.projection.status === 'writing'
          ? event.kind === 'observe'
            ? 'running'
            : 'queued'
          : card.projection.status,
      ...clipSource(card.body),
    })
  }

  /** 原文声明不执行程序，只有整份响应通过协议检查才表示绑定成功。 */
  public accept(turnId: string): void {
    for (const [id, { projection }] of this.cards)
      if (
        projection.turnId === turnId &&
        projection.kind === 'blobs' &&
        projection.status === 'queued'
      )
        this.update(id, { status: 'succeeded' })
  }

  /** 回合的执行摘要按顺序对上这一回合的卡；程序事件没建出卡的，按摘要补一张，之后的追踪沿用它。 */
  public trace(trace: ActTurnTrace): void {
    for (const execution of trace.executions) {
      const adopted = `conversation:script:${trace.runId}:${trace.turnId}:${execution.executionId}`
      const id =
        this.turns.get(trace.turnId)?.[execution.position] ??
        (this.cards.has(adopted)
          ? adopted
          : this.open(adopted, 'execute', trace.runId, trace.turnId, 'writing'))
      const card = this.cards.get(id)!
      const executions = this.turns.get(trace.turnId) ?? []
      executions[execution.position] = id
      this.turns.set(trace.turnId, executions)
      this.executionCards.set(execution.executionId, id)
      const info =
        'preflight' in execution && isPlainObject(execution.preflight)
          ? execution.preflight
          : undefined
      const applied = info?.applied
      let repairNote: string | undefined
      if (
        isPlainObject(applied) &&
        isFiniteNumber(applied.line) &&
        isFiniteNumber(applied.column) &&
        isString(applied.inserted) &&
        isString(applied.removed)
      ) {
        const change = applied.inserted ? `补入 ${applied.inserted}` : `移除 ${applied.removed}`
        repairNote = `预检自动修正 ${applied.line}:${applied.column} ${change}`.slice(0, 160)
      }
      if (isString(info?.retryOf) && execution.failure?.code !== 'CANCELLED') {
        const key = `${trace.runId}:${info.retryOf}`
        this.replaced.add(key)
        const draft = this.drafts.get(key)
        if (draft) this.update(draft, { status: 'discarded' })
        repairNote = '预检后局部修改'
      }
      if (isString(info?.draftRef) && execution.failure?.code === 'SCRIPT_CHECK') {
        const key = `${trace.runId}:${info.draftRef}`
        this.drafts.set(key, id)
        if (this.replaced.has(key)) {
          this.update(id, { status: 'discarded' })
          continue
        }
      }
      const calls = trace.invocations
        .filter((invocation) => invocation.executionId === execution.executionId)
        .map((invocation) => invocation.summary)
      const language = scriptLanguage(execution.language)
      this.update(id, {
        ...(this.options.showScriptLanguage && language ? { language } : {}),
        status: settledStatus(execution, calls),
        calls,
        error: describeFailure(execution.failure),
        durationMs: toNullable(execution.durationMs),
        processOutput: execution.processOutput,
        processOutputTruncated: execution.processOutputTruncated,
        repairNote,
        ...clipSource(repairNote ? execution.source : card.body || execution.source),
        ...(repairNote && execution.sourceTruncated ? { sourceTruncated: true } : {}),
      })
    }
    this.observe(trace)
    // 已进入后续回合且追踪完整：没有实际执行身份的预览不会再被派发。
    if (trace.nextTurnId && isEmpty(trace.gaps)) {
      const dispatched = new Set(this.executionCards.values())
      for (const [id, { projection }] of this.cards)
        if (
          projection.turnId === trace.turnId &&
          projection.kind === 'execute' &&
          !dispatched.has(id) &&
          ['writing', 'queued'].includes(projection.status)
        )
          this.update(id, { status: 'cancelled' })
    }
  }

  /** 这段执行的卡片；还没从追踪里对上时为 null。 */
  public cardOf(executionId: string): Nullable<string> {
    return toNullable(this.executionCards.get(executionId))
  }

  /** 异步脚本可能跨过模型回合；旧回合仍在执行的卡也要继续读追踪，直到收到实际结局。 */
  public pendingTurns(): readonly string[] {
    return [
      ...new Set(
        [...this.cards.values()]
          .filter(
            ({ projection }) => projection.status === 'queued' || projection.status === 'running'
          )
          .map(({ projection }) => projection.turnId)
      ),
    ]
  }

  /** 协议没通过的回合一段程序都没执行：撤掉它写的卡，修复后的回合会重新写。 */
  public reject(turnId: string): void {
    for (const [id, { projection }] of this.cards)
      if (projection.turnId === turnId) this.update(id, { status: 'discarded' })
    this.turns.delete(turnId)
    this.programPositions.delete(turnId)
    this.observations.delete(turnId)
  }

  /** 运行结束：还在编写或执行中的卡不会再有结果，按取消收尾。 */
  public settle(): void {
    for (const [id, card] of this.cards)
      if (['writing', 'queued', 'running'].includes(card.projection.status))
        this.update(id, { status: 'cancelled' })
  }

  /**
   * 观察摘要：喂进这一帧的运行发生在这一回合响应之前，记到第一次读到这一回合时登记上的那张卡；再处理这一
   * 回合的登记，登记上了之后的运行就归新卡。登记被拒的卡标成失败，原来那张照常接着收运行结果。
   */
  private observe(trace: ActTurnTrace): void {
    const { registration, run } = trace.observation
    if (!this.runTargets.has(trace.turnId)) this.runTargets.set(trace.turnId, this.watching?.card)
    const target = this.runTargets.get(trace.turnId)
    if (run && target) {
      const calls = trace.invocations
        .filter((invocation) => invocation.executionId === run.executionId)
        .map((invocation) => invocation.summary)
      this.update(target, {
        status: settledStatus(run, calls),
        calls,
        error: describeFailure(run.failure),
        durationMs: toNullable(run.durationMs),
      })
    }
    if (!registration) return
    const adopted = `conversation:script:${trace.runId}:${trace.turnId}:observe`
    const id =
      this.observations.get(trace.turnId) ??
      (this.cards.has(adopted)
        ? adopted
        : this.open(adopted, 'observe', trace.runId, trace.turnId, 'running'))
    this.observations.set(trace.turnId, id)
    const card = this.cards.get(id)!
    const rejected = registration.status === 'rejected'
    // 同一回合的追踪会读不止一次：卡已经收过运行结果时，登记结果不把它盖回去
    if (card.projection.status === 'writing' || card.projection.status === 'running' || rejected)
      this.update(id, {
        status: rejected ? 'failed' : 'succeeded',
        error: describeFailure(registration.failure),
        ...clipSource(card.body || registration.source),
      })
    if (rejected) return
    if (!this.watching || trace.request.sequence >= this.watching.sequence)
      this.watching = {
        sequence: trace.request.sequence,
        card: registration.status === 'cleared' ? undefined : id,
      }
  }

  /** 登记一张空卡；由调用方在内容就绪后发出。 */
  private open(
    id: string,
    kind: ConversationScriptKind,
    runId: string,
    turnId: string,
    status: 'writing' | 'running'
  ): string {
    this.cards.set(id, {
      projection: {
        id,
        kind,
        runId,
        turnId,
        status,
        ...(this.options.showScriptLanguage ? { language: 'node' as const } : {}),
        source: '',
        sourceTruncated: false,
        calls: [],
        error: null,
        durationMs: null,
      },
      body: '',
      delivered: '',
    })
    return id
  }

  private update(id: string, patch: Partial<ConversationScriptProjection>): void {
    const card = this.cards.get(id)
    if (!card) return
    const started = patch.status === 'running' && card.projection.status !== 'running'
    card.projection = {
      ...card.projection,
      ...patch,
      ...(started ? { startedAt: this.options.now?.() ?? Date.now(), durationMs: null } : {}),
    }
    this.publish(id)
  }

  private publish(id: string): void {
    const card = this.cards.get(id)!
    // 子会话追踪可携带全文，不能依赖上游已裁剪，否则一个长结果会让整条子任务更新被界面拒收。
    const { processOutput, processOutputTruncated, calls } = card.projection
    card.projection = {
      ...card.projection,
      processOutput: processOutput?.slice(0, scriptPreview.output),
      processOutputTruncated:
        processOutputTruncated ||
        (processOutput ? processOutput.length > scriptPreview.output : processOutputTruncated),
      calls: calls.map((call) => ({
        ...call,
        input: call.input.slice(0, scriptPreview.input),
        output: call.output.slice(0, scriptPreview.output),
        inputTruncated: call.inputTruncated || call.input.length > scriptPreview.input,
        outputTruncated: call.outputTruncated || call.output.length > scriptPreview.output,
      })),
    }
    const fingerprint = JSON.stringify(card.projection)
    if (fingerprint === card.delivered) return
    card.delivered = fingerprint
    this.emit(card.projection)
  }
}

function clipSource(
  text: string
): Pick<ConversationScriptProjection, 'source' | 'sourceTruncated'> {
  return {
    source: text.slice(0, ConversationScriptSourceMaxChars),
    sourceTruncated: text.length > ConversationScriptSourceMaxChars,
  }
}

/** 能力调用失败时脚本运行时给模型附上的「(call …, effect …)」；卡片展开后逐次调用都有，原因行不重复。 */
const CallSuffix = / \(call [^,)]+, effect [a-z]+\)$/u

/** 卡片上的一句原因：失败带出错行。 */
function describeFailure(failure: Nullable<ActExecutionFailure>): Nullable<string> {
  if (!failure) return null
  const message = failure.message.replace(CallSuffix, '')
  return isNull(failure.line)
    ? message
    : `Line ${failure.line}${message.startsWith('column ') ? ', ' : ': '}${message}`
}

/**
 * 卡片的结局。外部效果未知是运行时和模型之间要核对的事，不在卡上说，只按这一步自己做到了哪儿算：
 * 脚本出错或有调用失败算失败，有调用被取消或没落定算取消，都好好做完了算成功。
 */
function settledStatus(
  summary: Pick<ActExecutionSummary, 'status' | 'failure'>,
  calls: readonly ActInvocationSummary[]
): Exclude<ActExecutionSummary['status'], 'unknown'> {
  // 卡片终态规则由平台统一实现，两个宿主显示一致。
  return runtimeReports.scriptCardStatus(summary, calls)
}
