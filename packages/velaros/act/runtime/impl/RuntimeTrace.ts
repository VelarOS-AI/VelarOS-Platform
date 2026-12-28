import type {
  ContextInvocationJournalApi,
  ContextRecord,
  ContextState,
  ContextStorage,
} from '@velaros-ai/context'
import {
  isNull,
  isPlainObject,
  isString,
  isUndefined,
  Log,
  optionalWhen,
  toNullable,
  toOptional,
} from '@velaros-ai/core'
import { isEmpty } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import { TimerScope } from '@velaros-ai/core/utils/TimerScope'

import { SearchActivityTitlePrefix, SearchModuleId } from '../../search/contract/constants.js'
import type { SearchActivityStart, SearchResult } from '../../search/types.js'
import type { ModelToolBinding } from '../types/model-tools.js'
import type { ProgramLeaseState, ScriptControlReceipt } from '../types/runtime.js'
import type { ScriptExecutionReceipt, ScriptSubmissionReceipt } from '../types/session.js'
import type {
  ActAgentSummary,
  ActExecutionSummary,
  ActObservationRegistration,
  ActObservationRun,
  ActSessionActivityEntry,
  ActSessionActivityPage,
  ActTracePage,
  ActTraceQuery,
  ActTraceRecord,
  ActTurnTrace,
  TraceChildPhase,
} from '../types/trace.js'
import type { TraceReadState } from '../types/trace-read.js'
import {
  executionDuration,
  executionOutcome,
  executionProcessOutput,
} from '../utils/execution-outcome.js'
import { modelAccounting, programAccounting } from '../utils/trace-accounting.js'
import {
  childAnswerText,
  summarizeInvocation,
  summarizeModelRequest,
} from '../utils/tracePresentation.js'
import { ActRuntimeTuning } from '../utils/tuning.js'

/** 只读连接既有记录，不执行代码或生成事实正文。 */
export interface RuntimeTraceApi {
  /** 按持久归属读取根会话或已关闭支线。 */
  page(input?: ActTraceQuery): Promise<ActTracePage>
  /** 只读当前任务的支线目录，不加载模型请求与历史正文。 */
  branches(): Promise<ActTracePage['branches']>
  /** 在当前会话内解析模型回合，并按总预算读取证据。 */
  read(turnId: string, maxChars?: number): Promise<ActTurnTrace>
}

/** 从唯一存储及 Kernel 日志连接证据，缺失记录不推断成执行成功。 */
export class RuntimeTrace implements RuntimeTraceApi {
  private readonly log = Log.tag('RuntimeTrace')

  public constructor(
    private readonly sessionId: string,
    private readonly storage: ContextStorage,
    private readonly journal: ContextInvocationJournalApi
  ) {}

  public async branches(): Promise<ActTracePage['branches']> {
    const root = await this.storage.selectSnapshot(this.sessionId, [
      { titlePrefix: 'model-tool:node:', latestPerTitle: true },
    ])
    const bindings = await this.readBindings(root?.records ?? [])
    return bindings.filter((item) => item.rootTaskId === root?.metadata.task?.id)
  }

  private async readBindings(records: readonly ContextRecord[]): Promise<ModelToolBinding[]> {
    const nodes = [
      ...new Map(
        records
          .filter((record) => record.title.startsWith('model-tool:node:'))
          .map((record) => [record.title, record])
      ).values(),
    ]
    const bindings: ModelToolBinding[] = []
    for (const record of nodes) {
      const body = await this.storage.get(this.sessionId, record.objectId)
      if (isNull(body)) throw new AppError('NOT_FOUND', '模型工具归属记录原文缺失')
      bindings.push(JSON.parse(body))
    }
    return bindings
  }

  public async page(input: ActTraceQuery = {}): Promise<ActTracePage> {
    const {
      after = 0,
      limit = 8,
      activityAfter = 0,
      activityLimit = 8,
      maxChars = ActRuntimeTuning.frameChars,
      fullContent = false,
      sessionId = this.sessionId,
    } = input
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 32 ||
      !Number.isSafeInteger(activityAfter) ||
      activityAfter < 0 ||
      !Number.isSafeInteger(activityLimit) ||
      activityLimit < 1 ||
      activityLimit > 32 ||
      !Number.isSafeInteger(maxChars) ||
      maxChars < 1 ||
      maxChars > 8_000_000
    )
      throw new AppError('VALIDATION', '追踪分页或正文预算无效')
    // 同步存储的 async 方法只产生微任务；每页先让 IO 和取消回调得到运行机会。
    await TimerScope.sleep(0)
    let root: Nullable<ContextState>
    if (sessionId !== this.sessionId) {
      // 支线只需要根的当前归属目录，不能为每一页重复解析根的全部历史。
      const selected = await this.storage.selectSnapshot(this.sessionId, [
        { titlePrefix: 'model-tool:node:', latestPerTitle: true },
      ])
      root = selected ? { ...selected.metadata, records: selected.records } : null
    } else root = await this.storage.load(this.sessionId)
    const bindings = await this.readBindings(root?.records ?? [])
    if (
      sessionId !== this.sessionId &&
      !bindings.some(
        (item) => item.sessionId === sessionId && item.rootSessionId === this.sessionId
      )
    )
      throw new AppError('PERMISSION', '支线不属于指定根会话')
    const snapshot = sessionId === this.sessionId ? root : await this.storage.load(sessionId)
    const requests = (snapshot?.records ?? []).filter(
      (record) => record.title === 'model-request' && record.sequence > after
    )
    const trace = new RuntimeTrace(sessionId, this.storage, this.journal)
    const readState: TraceReadState = {
      records: new Map((snapshot?.records ?? []).map((record) => [record.ref.id, record])),
      bodies: new Map(),
      bodyChars: 0,
      yieldedAt: Date.now(),
    }
    const turns: ActTurnTrace[] = []
    let remaining = fullContent ? Number.POSITIVE_INFINITY : maxChars
    let cursor = after
    for (const request of requests.slice(0, limit)) {
      if (remaining < 1) break
      const value = await trace.readSnapshot(
        request.ref.id,
        remaining,
        snapshot,
        fullContent,
        readState
      )
      turns.push(value)
      cursor = request.sequence
      remaining -=
        [
          value.request,
          value.response,
          value.decision,
          ...value.records,
          ...value.invocations,
        ].reduce((sum, item) => sum + (item?.body?.length ?? 0), 0) +
        value.invocations.reduce(
          (sum, item) =>
            sum +
            item.summary.input.length +
            item.summary.output.length +
            (item.summary.projectChange?.diff.length ?? 0),
          0
        ) +
        value.executions.reduce(
          (sum, item) => sum + item.source.length + (item.processOutput?.length ?? 0),
          0
        ) +
        (value.observation.registration?.source.length ?? 0) +
        (value.observation.run?.source.length ?? 0) +
        value.agents.reduce((sum, item) => sum + item.task.length + item.answer.length, 0)
    }
    const sessionActivity = await trace.activitySnapshot(
      snapshot,
      activityAfter,
      activityLimit,
      Math.max(0, remaining),
      fullContent
    )
    return {
      rootSessionId: this.sessionId,
      sessionId,
      branches: bindings.filter((item) => item.rootTaskId === root?.task?.id),
      turns,
      sessionActivity,
      accounting: {
        programs: programAccounting(turns),
        modelRequests: {
          known: turns.filter((turn) => turn.modelAccounting.usage.coverage === 'known').length,
          unknown: turns.filter((turn) => turn.modelAccounting.usage.coverage === 'unknown').length,
          inflight: turns.filter((turn) => turn.modelAccounting.usage.coverage === 'inflight')
            .length,
        },
      },
      nextAfter: requests.some((record) => record.sequence > cursor) ? cursor : null,
      snapshotVersion: toNullable(snapshot?.version),
    }
  }

  private async activitySnapshot(
    snapshot: Nullable<ContextState>,
    after: number,
    limit: number,
    maxChars: number,
    fullContent: boolean
  ): Promise<ActSessionActivityPage> {
    const records = snapshot?.records ?? []
    const starts = records.filter(
      (record) => record.sequence > after && /^script:execution:[0-9a-f-]{36}$/u.test(record.title)
    )
    const entries: ActSessionActivityEntry[] = []
    let remaining = fullContent ? Number.POSITIVE_INFINITY : maxChars
    let cursor = after
    for (const start of starts.slice(0, limit)) {
      const executionId = start.title.slice('script:execution:'.length)
      const gaps: string[] = []
      const startBody = await this.storage.get(this.sessionId, start.objectId)
      let started: unknown
      try {
        started = isNull(startBody) ? undefined : JSON.parse(startBody)
      } catch (error) {
        this.log.debug('会话活动起始事实无法解释', {
          ref: start.ref,
          error: AppError.getMessage(error),
        })
      }
      const details =
        isPlainObject(started) && started.executionId === executionId ? started : undefined
      if (!details) gaps.push(`活动起始事实缺失或无效：${start.ref.id}`)
      const results = records.filter((record) => record.title === `script:${executionId}:result`)
      const activityRecords: ActTraceRecord[] = []
      for (const record of [start, ...results]) {
        const body =
          record === start ? startBody : await this.storage.get(this.sessionId, record.objectId)
        if (isNull(body)) gaps.push(`原文缺失：${record.ref.id}`)
        const text = isNull(body) ? null : body.slice(0, remaining)
        remaining -= text?.length ?? 0
        activityRecords.push({
          ref: record.ref,
          createdAt: record.createdAt,
          sequence: record.sequence,
          title: record.title,
          chars: record.chars,
          body: text,
          truncated: !isNull(body) && text!.length < body.length,
          sources: record.sources,
        })
      }
      if (isEmpty(results)) gaps.push(`活动尚无宿主结果：${executionId}`)
      const invocations: Array<ActTurnTrace['invocations'][number]> = []
      // 当前 journal 与目录快照分别读取；迟到事实保留在原 executionId，读取不会等待物理 IO。
      for (const invocation of await this.journal.list(this.sessionId, executionId)) {
        const summary = summarizeInvocation(invocation, remaining, fullContent)
        remaining -=
          summary.input.length + summary.output.length + (summary.projectChange?.diff.length ?? 0)
        const body = JSON.stringify(invocation)
        const text = body.slice(0, remaining)
        remaining -= text.length
        invocations.push({
          id: invocation.prepared.id,
          executionId,
          chars: body.length,
          body: text,
          truncated: text.length < body.length,
          summary,
        })
      }
      entries.push({
        executionId,
        taskId: isString(details?.taskId) ? details.taskId : null,
        mode: details?.mode === 'execute' || details?.mode === 'observe' ? details.mode : null,
        kind: !details
          ? 'unknown'
          : details.kind === 'snapshot-capture'
            ? 'snapshot-capture'
            : 'script-execution',
        startedSequence: start.sequence,
        startRef: start.ref,
        resultRef: toNullable(results.at(-1)?.ref),
        records: activityRecords,
        invocations,
        gaps,
      })
      cursor = start.sequence
    }
    return {
      scope: 'session',
      sessionId: this.sessionId,
      entries,
      nextAfter: starts.some((record) => record.sequence > cursor) ? cursor : null,
      snapshotVersion: toNullable(snapshot?.version),
    }
  }

  public async read(
    turnId: string,
    maxChars: number = ActRuntimeTuning.frameChars
  ): Promise<ActTurnTrace> {
    if (!turnId || !Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > 8_000_000)
      throw new AppError('VALIDATION', '回合身份或追踪正文预算无效')
    await TimerScope.sleep(0)
    const snapshot = await this.storage.load(this.sessionId)
    return this.readSnapshot(turnId, maxChars, snapshot)
  }

  private async readSnapshot(
    turnId: string,
    maxChars: number,
    snapshot: Nullable<ContextState>,
    fullContent = false,
    shared?: TraceReadState
  ): Promise<ActTurnTrace> {
    const records = snapshot?.records ?? []
    const recordById = shared?.records ?? new Map(records.map((record) => [record.ref.id, record]))
    const requestRecord = records.find(
      (record) => record.ref.id === turnId && record.title === 'model-request'
    )
    if (!requestRecord) throw new AppError('NOT_FOUND', '当前会话没有这个模型回合')
    const cache = new Map<string, Nullable<string>>()
    const gaps: string[] = []
    let yieldedAt = shared?.yieldedAt ?? Date.now()
    const raw = async (record: ContextRecord): Promise<Nullable<string>> => {
      if (Date.now() - yieldedAt >= ActRuntimeTuning.traceReadSliceMs) {
        await TimerScope.sleep(0)
        yieldedAt = Date.now()
        if (shared) shared.yieldedAt = yieldedAt
      }
      if (!cache.has(record.ref.id)) {
        const body = shared?.bodies.has(record.objectId)
          ? shared.bodies.get(record.objectId)!
          : await this.storage.get(this.sessionId, record.objectId)
        cache.set(record.ref.id, body)
        if (
          shared &&
          !shared.bodies.has(record.objectId) &&
          shared.bodies.size < ActRuntimeTuning.tracePageCacheEntries &&
          shared.bodyChars + (body?.length ?? 0) <= ActRuntimeTuning.tracePageCacheChars
        ) {
          shared.bodies.set(record.objectId, body)
          shared.bodyChars += body?.length ?? 0
        }
        if (isNull(body)) gaps.push(`原文缺失：${record.ref.id}`)
      }
      return cache.get(record.ref.id)!
    }
    const requestBody = await raw(requestRecord)
    if (isNull(requestBody)) throw new AppError('NOT_FOUND', '模型请求原文缺失，不能重建回合身份')
    const request = JSON.parse(requestBody)
    let next: Optional<ContextRecord>
    let boundary =
      records.find(
        (record) => record.sequence > requestRecord.sequence && record.title === 'model-request'
      )?.sequence ?? Infinity
    for (const record of records)
      if (record.sequence > requestRecord.sequence && record.title === 'model-request') {
        const body = await raw(record)
        if (!isNull(body) && JSON.parse(body).runId === request.runId) {
          next = record
          break
        }
      }
    const linked = (record: ContextRecord) =>
      record.sources.some((ref) => ref.sessionId === this.sessionId && ref.id === turnId)
    const decision = records.findLast(
      (record) => record.title === 'model-response' && linked(record)
    )
    const decisionBody = decision ? await raw(decision) : null
    const decoded = isNull(decisionBody) ? undefined : JSON.parse(decisionBody)
    // 没有响应不证明仍在请求；只有当前最后请求、活跃运行和未过期任务租约同时成立才记 inflight。
    const latestRequest = !records.some(
      (record) => record.title === 'model-request' && record.sequence > requestRecord.sequence
    )
    const stateRecord =
      !decision && latestRequest
        ? records.findLast((record) => record.title === 'act:state')
        : undefined
    const stateBody = stateRecord ? await raw(stateRecord) : null
    const activeRun: unknown = isNull(stateBody) ? undefined : JSON.parse(stateBody)
    const inflight =
      !decision &&
      latestRequest &&
      isPlainObject(activeRun) &&
      activeRun.id === request.runId &&
      activeRun.status === 'thinking' &&
      !!snapshot?.task?.lease &&
      snapshot.task.lease.expiresAt > Date.now() &&
      ['executing', 'context-pending', 'view-ready'].includes(snapshot.task.status)
    const accounting = modelAccounting(decoded, inflight)
    const response =
      decoded?.rawRef?.sessionId === this.sessionId
        ? records.find((record) => record.ref.id === decoded.rawRef.id)
        : records.findLast((record) => record.kind === 'assistant' && linked(record))
    if (!decision) gaps.push('本次请求尚无持久化协议判定')
    if (!response && !(request.automatic === true && decoded?.responseOmitted === true))
      gaps.push('本次请求尚无持久化模型原文')
    const selected = new Set<string>()
    const executions = new Set<string>()
    // 本回合响应派发的一次性执行，按声明顺序；取每次派发的最后一份控制回执
    const dispatched: Array<ScriptControlReceipt | ScriptExecutionReceipt> = []
    // 终态回执只包含执行结果；预检信息取同一执行身份最初的控制回执。
    const preflights = new Map<string, ActExecutionSummary['preflight']>()
    // 本回合响应登记的观察，同样取最后一份控制回执
    let registered: Optional<ScriptControlReceipt>
    // 喂进本回合请求的那次观察运行
    let observed: Optional<{
      sourceRef?: string
      resultRef?: string
      freshness?: ActObservationRun['collection']
    }>
    const select = (record: Optional<ContextRecord>) => {
      if (record) selected.add(record.ref.id)
    }
    const byRef = (id: Optional<string>) => {
      const record = id ? recordById.get(id) : undefined
      if (id && !record) gaps.push(`引用记录缺失：${id}`)
      return record
    }
    const dispatches = records.filter(
      (record) => record.title === 'script:dispatch' && linked(record)
    )
    if (
      decoded?.status === 'accepted' &&
      !isUndefined(decoded.decoded?.submission) &&
      isEmpty(dispatches)
    )
      gaps.push('协议已接受，尚无脚本派发记录')
    for (const dispatch of dispatches) {
      select(dispatch)
      const body = await raw(dispatch)
      if (isNull(body)) continue
      const { controlId } = JSON.parse(body)
      const receipts = records.filter((record) => record.title === `script:control:${controlId}`)
      if (isEmpty(receipts)) gaps.push(`派发尚无控制回执：${controlId}`)
      for (const [index, record] of receipts.entries()) {
        select(record)
        const saved = await raw(record)
        if (isNull(saved)) continue
        const receipt = JSON.parse(saved).receipt as ScriptSubmissionReceipt
        if (index === receipts.length - 1) {
          dispatched.push(...(receipt.executions ?? (receipt.execute ? [receipt.execute] : [])))
          if (receipt.observe) registered = receipt.observe
        }
        for (const item of [receipt.observe, receipt.execute, ...(receipt.executions ?? [])])
          if (item) {
            if ('preflight' in item && item.preflight && item.executionId)
              preflights.set(item.executionId, { ...item.preflight, draftRef: item.draftRef })
            select(byRef(item.sourceRef))
            select(byRef(item.parentRef))
            select(byRef('draftRef' in item ? item.draftRef : undefined))
            if (item.executionId) executions.add(item.executionId)
            select(byRef(item.resultRef))
          }
      }
    }
    if (request.frameRef?.sessionId === this.sessionId) {
      // 只关联实际完成发布的帧引用；容量试算与迟到发布都不能冒充本次帧。
      const frameRecord = byRef(request.frameRef.id)
      if (
        frameRecord &&
        frameRecord.title.startsWith('context:frame:') &&
        frameRecord.sequence < requestRecord.sequence
      ) {
        select(frameRecord)
        const body = await raw(frameRecord)
        if (!isNull(body)) {
          const frame = JSON.parse(body)
          if (frameRecord.title !== `context:frame:${frame.frameId}`)
            throw new AppError('INVARIANT', '模型请求的帧引用与真实帧身份不一致')
          select(byRef(frame.input?.latest?.id))
          if (frame.input)
            for (const record of records)
              if (
                record.kind === 'user' &&
                record.sequence > frame.input.after &&
                record.sequence <= frame.input.through
              )
                select(record)
          for (const entry of frame.entries) select(byRef(entry.ref))
          observed = frame.observation
          select(byRef(frame.observation?.sourceRef))
          select(byRef(frame.observation?.resultRef))
          const historySelection = byRef(frame.observation?.historySelectionRef)
          if (historySelection?.title === 'observation:selection') {
            select(historySelection)
            const selection = await raw(historySelection)
            if (!isNull(selection)) {
              const request = JSON.parse(selection)
              if (request.kind === 'read' && isString(request.snapshotId)) {
                const snapshot = byRef(request.snapshotId)
                if (snapshot?.title === 'observation:snapshot') {
                  select(snapshot)
                  const transition = await raw(snapshot)
                  if (!isNull(transition)) {
                    const saved = JSON.parse(transition)
                    for (const ref of [saved.sourceRef, saved.captureRef, saved.resultRef])
                      if (ref?.sessionId === this.sessionId) select(byRef(ref.id))
                    const content =
                      saved.contentRef?.sessionId === this.sessionId
                        ? byRef(saved.contentRef.id)
                        : undefined
                    if (content?.title.startsWith('observation:content:')) {
                      select(content)
                      const body = await raw(content)
                      if (!isNull(body)) {
                        const locator = JSON.parse(body).locator
                        const ref =
                          locator?.kind === 'capture' ? locator.captureRef : locator?.resultRef
                        if (ref?.sessionId === this.sessionId) select(byRef(ref.id))
                      }
                    }
                  }
                }
              }
            }
          }
          const snapshot = byRef(frame.observation?.snapshotId)
          if (snapshot?.title === 'observation:snapshot') select(snapshot)
          for (const ref of frame.observation?.dynamicExchangeRefs ?? [])
            if (ref?.sessionId === this.sessionId) select(byRef(ref.id))
          const capture = frame.observation?.freshness?.snapshot
          if (isString(capture?.captureExecutionId)) {
            executions.add(capture.captureExecutionId)
            select(byRef(capture.captureResultRef))
            select(
              records.find(
                (record) => record.title === `script:execution:${capture.captureExecutionId}`
              )
            )
          }
          for (const record of records)
            if (
              record.title.startsWith('context:request-proof:') &&
              record.sources.some(
                (source) => source.sessionId === this.sessionId && source.id === frameRecord.ref.id
              )
            )
              select(record)
        }
      } else if (frameRecord) {
        gaps.push(`请求帧尚未发布或引用类型错误：${request.frameRef.id}`)
      }
    }
    // 首请求前已接受的引导属于本次运行的前序事实，不能因请求窗口下界丢失。
    const previousRequest = records.some(
      (record) => record.title === 'model-request' && record.sequence < requestRecord.sequence
    )
    if (!previousRequest)
      for (const record of records)
        if (record.title === 'act:event' && record.sequence < requestRecord.sequence) {
          const body = await raw(record)
          if (isNull(body)) continue
          const event = JSON.parse(body)
          if (
            event.runId === request.runId &&
            ['input', 'input-applied', 'input-retained'].includes(event.type) &&
            event.ref?.sessionId === this.sessionId
          ) {
            select(record)
            select(byRef(event.ref.id))
          }
        }
    // 记录发送前的租约与本次接收到下一请求之间的变化，不把当前最新状态冒充历史帧。
    select(
      records.findLast(
        (record) =>
          record.title === 'script:lease-state' && record.sequence < requestRecord.sequence
      )
    )
    for (const record of records)
      if (
        record.sequence > requestRecord.sequence &&
        record.sequence < boundary &&
        ['script:lease-state', 'act:event', 'act:state'].includes(record.title)
      ) {
        if (record.title === 'act:event' || record.title === 'act:state') {
          const body = await raw(record)
          if (isNull(body)) continue
          const event = JSON.parse(body)
          if ((event.runId ?? event.id) !== request.runId) continue
          select(record)
          if (
            ['input', 'input-applied', 'input-retained'].includes(event.type) &&
            event.ref?.sessionId === this.sessionId
          )
            select(byRef(event.ref.id))
          if (
            event.type === 'state' &&
            ['completed', 'cancelled', 'failed', 'context_blocked'].includes(event.status)
          )
            boundary = record.sequence + 1
        } else select(record)
      }
    for (const record of records)
      if (selected.has(record.ref.id)) {
        const match = /^script:([0-9a-f-]{36}):result$/u.exec(record.title)
        if (
          match &&
          !(
            record.ref.id === observed?.resultRef &&
            observed.freshness &&
            observed.freshness.status !== 'collected'
          )
        )
          executions.add(match[1]!)
      }
    for (const record of records)
      if ([...executions].some((id) => record.title === `script:${id}:result`)) select(record)
    // 请求显式关联准备快照；旧请求没有来源时不猜测最近清单。
    for (const ref of requestRecord.sources)
      if (ref.sessionId === this.sessionId) select(byRef(ref.id))
    // 结果的来源链包含真实源码、图片和版本；仅在当前会话内解析。
    for (const id of selected)
      for (const ref of recordById.get(id)!.sources)
        if (ref.sessionId === this.sessionId) select(byRef(ref.id))
    for (const record of records)
      if (
        record.title.startsWith('script:version:') &&
        selected.has(record.title.slice('script:version:'.length))
      )
        select(record)
    const journal = new Map<string, Awaited<ReturnType<ContextInvocationJournalApi['list']>>>()
    for (const executionId of executions)
      journal.set(executionId, await this.journal.list(this.sessionId, executionId))
    let remaining = maxChars
    const agentTasks = new Map<object, string>()
    const searches = new Map<string, ContextRecord>()
    for (const record of records)
      if (record.title.startsWith(SearchActivityTitlePrefix))
        searches.set(record.title.slice(SearchActivityTitlePrefix.length), record)
    const searchStarts = new Map<object, { record: ContextRecord; start: SearchActivityStart }>()
    // 子任务的说明先占正文预算；大请求和日志不能把线程的身份说明挤成空字符串。
    for (const entries of journal.values())
      for (const invocation of entries) {
        const { binding, operation, input } = invocation.prepared
        const startRecord = searches.get(invocation.prepared.id)
        let task: unknown
        if (startRecord && binding.moduleId === SearchModuleId && operation === 'search') {
          const body = await raw(startRecord)
          if (isNull(body)) continue
          const start: SearchActivityStart = JSON.parse(body)
          searchStarts.set(invocation, { record: startRecord, start })
          task = start.task
        } else if (binding.moduleId === 'velaros:agents' && ['start', 'resume'].includes(operation))
          task = isPlainObject(input) ? (operation === 'start' ? input.task : input.input) : ''
        else continue
        const text = (isString(task) ? task : '').slice(
          0,
          Math.max(
            0,
            fullContent ? remaining : Math.min(remaining, ActRuntimeTuning.parentTaskPreviewChars)
          )
        )
        agentTasks.set(invocation, text)
        remaining -= text.length
      }
    const project = async (record: ContextRecord): Promise<ActTraceRecord> => {
      // 正文预算耗尽后只核对存在性；不能为返回空字符串再加载整份历史租约。
      // 身份、状态等解析所需的 raw 仍完整读取，已有缓存也保留其缺失事实。
      const presenceOnly = remaining === 0 && !cache.has(record.ref.id)
      const body = presenceOnly
        ? (await this.storage.has(this.sessionId, record.objectId))
          ? ''
          : null
        : await raw(record)
      if (presenceOnly && isNull(body)) {
        cache.set(record.ref.id, null)
        gaps.push(`原文缺失：${record.ref.id}`)
      }
      const text = isNull(body) ? null : body.slice(0, remaining)
      remaining -= text?.length ?? 0
      return {
        ref: record.ref,
        createdAt: record.createdAt,
        sequence: record.sequence,
        title: record.title,
        chars: record.chars,
        body: text,
        truncated: !isNull(body) && text!.length < (presenceOnly ? record.chars : body.length),
        sources: record.sources,
      }
    }
    // 程序记录里的源码，按本页剩下的正文预算截取；记录读不出源码时记一处缺口，不让整页读取失败
    const programSource = async (
      ref: Optional<string>,
      execution = false
    ): Promise<Pick<ActExecutionSummary, 'source' | 'sourceTruncated' | 'language'>> => {
      const program = ref && recordById.get(ref) ? await raw(recordById.get(ref)!) : null
      let text: unknown = ''
      let language: ActExecutionSummary['language']
      if (!isNull(program))
        try {
          const data = JSON.parse(program) as { source?: unknown; language?: unknown }
          text = data.source
          if (isString(text)) language = isString(data.language) ? data.language : 'node'
        } catch (error) {
          this.log.debug('程序记录读不出源码', { ref, error: AppError.getMessage(error) })
          gaps.push(`程序记录读不出源码：${ref}`)
        }
      const full = isString(text) ? text : ''
      const source = full.slice(0, Math.max(0, fullContent ? remaining : Math.min(6000, remaining)))
      remaining -= source.length
      return {
        source,
        sourceTruncated: source.length < full.length,
        ...(execution && language ? { language } : {}),
      }
    }
    // 执行摘要跟踪异步任务的最新事实；历史请求帧仍只关联当时的租约记录。
    const leaseRecord = records.findLast((record) => record.title === 'script:lease-state')
    const leaseBody = leaseRecord ? await raw(leaseRecord) : null
    const lease: Optional<ProgramLeaseState> = isNull(leaseBody) ? undefined : JSON.parse(leaseBody)
    const summaries: ActExecutionSummary[] = []
    for (const [position, item] of dispatched.entries()) {
      if (!item.executionId) continue
      const result = records.findLast(
        (record) => record.title === `script:${item.executionId}:result`
      )
      const saved = result ? await raw(result) : null
      const persisted: unknown = isNull(saved) ? undefined : JSON.parse(saved)
      // 没过检查的执行没有运行结果，控制回执本身就是它的结局
      const rejected = 'status' in item && item.status === 'rejected'
      const outcome = executionOutcome(
        rejected ? item : persisted,
        (journal.get(item.executionId) ?? []).map((invocation) => invocation.receipt)
      )
      const ref = item.sourceRef ?? ('draftRef' in item ? item.draftRef : undefined)
      const processText = executionProcessOutput(persisted)
      const processOutput = processText?.slice(
        0,
        Math.max(0, fullContent ? remaining : Math.min(6000, remaining))
      )
      remaining -= processOutput?.length ?? 0
      summaries.push({
        preflight: preflights.get(item.executionId),
        executionId: item.executionId,
        position,
        ...outcome,
        status:
          !rejected &&
          isUndefined(persisted) &&
          lease?.jobs?.some(
            (job) => job.executionId === item.executionId && job.status === 'queued'
          )
            ? 'queued'
            : outcome.status,
        durationMs: rejected ? null : executionDuration(persisted),
        ...(isUndefined(processText)
          ? {}
          : { processOutput, processOutputTruncated: processOutput!.length < processText.length }),
        ...(await programSource(ref, true)),
      })
    }
    let registration: Nullable<ActObservationRegistration> = null
    if (
      registered &&
      ['updated', 'unchanged', 'cleared', 'rejected', 'selected'].includes(registered.status)
    ) {
      const status = registered.status as ActObservationRegistration['status']
      registration = {
        status,
        // 没登记上的控制回执带着诊断，与没过检查的执行同一套原因
        failure: status === 'rejected' ? executionOutcome(registered, []).failure : null,
        ...(status === 'cleared' || status === 'selected'
          ? { source: '', sourceTruncated: false }
          : await programSource(registered.sourceRef ?? registered.draftRef)),
      }
      if (status === 'selected')
        Object.assign(registration, { selectionRef: registered.selectionRef })
    }
    let run: Nullable<ActObservationRun> = null
    const observation = observed?.resultRef ? recordById.get(observed.resultRef) : undefined
    const observationId = observation
      ? /^script:([0-9a-f-]{36}):result$/u.exec(observation.title)?.[1]
      : undefined
    if (observation && observationId) {
      const saved = await raw(observation)
      const persisted: unknown = isNull(saved) ? undefined : JSON.parse(saved)
      const receipts =
        journal.get(observationId) ?? (await this.journal.list(this.sessionId, observationId))
      run = {
        collection: toOptional(observed?.freshness),
        executionId: observationId,
        ...executionOutcome(
          persisted,
          receipts.map((invocation) => invocation.receipt)
        ),
        durationMs: executionDuration(persisted),
        ...(await programSource(observed?.sourceRef)),
      }
    }
    // 本回合执行里派发或续跑的子任务：start、resume 的回执就是 job。同一个子任务可以续跑好几次，它的
    // 持久记录按段切开：派发或续跑写下的那份还没有 pending，是一段的开头，之后的提问、回答与收束都记在这一段。
    // 本回合第 k 次派发或续跑它，对应本回合请求之后它开始的第 k 段；状态、回答与耗时都只取那一段
    const phases = new Map<string, TraceChildPhase[]>()
    const childPhases = async (id: string) => {
      if (!phases.has(id)) {
        const list: TraceChildPhase[] = []
        for (const record of records) {
          if (record.title !== `act:child:${id}` || record.sequence < requestRecord.sequence)
            continue
          const body = await raw(record)
          if (isNull(body)) continue
          const job: Record<string, unknown> = JSON.parse(body)
          if (job.status === 'running' && !('pending' in job))
            list.push({ first: record, last: record, job })
          else if (!isEmpty(list)) list[list.length - 1] = { ...list.at(-1)!, last: record, job }
        }
        phases.set(id, list)
      }
      return phases.get(id)!
    }
    const claimed = new Map<string, number>()
    const invocations: Array<ActTurnTrace['invocations'][number]> = []
    for (const executionId of executions)
      for (const invocation of journal.get(executionId)!) {
        const summary = summarizeInvocation(invocation, remaining, fullContent)
        remaining -=
          summary.input.length + summary.output.length + (summary.projectChange?.diff.length ?? 0)
        const rawBody = JSON.stringify(invocation)
        invocations.push({
          id: invocation.prepared.id,
          executionId: invocation.prepared.executionId,
          chars: rawBody.length,
          body: '',
          truncated: rawBody.length > 0,
          summary,
        })
      }
    const agents: ActAgentSummary[] = []
    for (const item of dispatched) {
      if (!item.executionId) continue
      for (const invocation of journal.get(item.executionId) ?? []) {
        const search = searchStarts.get(invocation)
        if (search) {
          const receipt = invocation.receipt
          const report =
            receipt?.outcome === 'succeeded' ? (receipt.value as SearchResult) : undefined
          const execution = summaries.find(({ executionId }) => executionId === item.executionId)
          const status =
            receipt?.outcome === 'cancelled'
              ? 'cancelled'
              : receipt?.outcome === 'failed' || report?.status === 'failed'
                ? 'failed'
                : receipt?.outcome === 'succeeded'
                  ? 'completed'
                  : execution?.status === 'running' &&
                      (snapshot?.task?.lease?.expiresAt ?? 0) > Date.now()
                    ? 'running'
                    : 'interrupted'
          const answer = report
            ? [
                report.status === 'completed' ? '' : `${report.status}: ${report.stopReason}`,
                ...report.findings.map(({ text }) => text),
                ...report.gaps.map(({ detail }) => detail),
              ]
                .filter(Boolean)
                .join('\n')
            : ''
          const answerText = answer.slice(0, Math.max(0, remaining))
          remaining -= answerText.length
          const startedAt = Date.parse(search.record.createdAt)
          const settledAt = Date.parse(receipt?.lifecycle?.settledAt ?? '')
          agents.push({
            ...search.start,
            startedAt,
            executionId: item.executionId,
            task: agentTasks.get(invocation) ?? '',
            status,
            error:
              receipt?.error?.message ?? (report?.status === 'failed' ? report.stopReason : null),
            answer: answerText,
            answerTruncated: answerText.length < answer.length,
            durationMs: Number.isFinite(settledAt) ? Math.max(0, settledAt - startedAt) : null,
          })
          continue
        }
        const { binding, input, operation } = invocation.prepared
        const job: unknown = invocation.receipt?.value
        if (
          binding.moduleId !== 'velaros:agents' ||
          !['start', 'resume'].includes(operation) ||
          !isPlainObject(job) ||
          !isString(job.id) ||
          !isString(job.sessionId) ||
          !isString(job.profile)
        )
          continue
        const index = claimed.get(job.id) ?? 0
        claimed.set(job.id, index + 1)
        const phase = (await childPhases(job.id))[index]
        const latest = phase?.job ?? job
        const taskText = agentTasks.get(invocation) ?? ''
        const title =
          isPlainObject(input) && isString(input.title)
            ? input.title
                .trim()
                .replace(/\s+/gu, ' ')
                .slice(0, ActRuntimeTuning.agentTitleChars)
                .trimEnd()
            : ''
        const resultId =
          isPlainObject(latest.result) && isString(latest.result.id) ? latest.result.id : ''
        const resultRecord = recordById.get(resultId)
        const note = resultRecord ? await raw(resultRecord) : null
        const answer = isNull(note) ? '' : childAnswerText(JSON.parse(note))
        const answerText = answer.slice(0, Math.max(0, remaining))
        remaining -= answerText.length
        const status = (
          isString(latest.status) ? latest.status : 'running'
        ) as ActAgentSummary['status']
        const settled = !['running', 'waiting'].includes(status)
        const startedAt = Date.parse(phase?.first.createdAt ?? '')
        const settledAt = Date.parse((resultRecord ?? phase?.last)?.createdAt ?? '')
        agents.push({
          startedAt: optionalWhen(Number.isFinite(startedAt), startedAt),
          id: job.id,
          sessionId: job.sessionId,
          executionId: item.executionId,
          profile: isString(latest.profile) ? latest.profile : job.profile,
          ...(title ? { title } : {}),
          task: taskText,
          status,
          error: isString(latest.error) ? latest.error : null,
          answer: answerText,
          answerTruncated: answerText.length < answer.length,
          durationMs:
            settled && Number.isFinite(startedAt) && Number.isFinite(settledAt)
              ? Math.max(0, settledAt - startedAt)
              : null,
        })
      }
    }
    // 原始结果先分配正文预算，元数据和历史租约最后投影。
    // 截图等大正文不能挤掉已成功执行的 stdout、调用结果与子任务回答。
    const requestSummary = summarizeModelRequest(request)
    const projectedInvocations = invocations.map((invocation) => {
      const record = journal
        .get(invocation.executionId)!
        .find((item) => item.prepared.id === invocation.id)!
      const rawBody = JSON.stringify(record)
      const body = rawBody.slice(0, Math.max(0, remaining))
      remaining -= body.length
      return { ...invocation, body, truncated: body.length < rawBody.length }
    })
    const requestTrace = await project(requestRecord)
    const responseTrace = response ? await project(response) : null
    const decisionTrace = decision ? await project(decision) : null
    selected.delete(requestRecord.ref.id)
    if (response) selected.delete(response.ref.id)
    if (decision) selected.delete(decision.ref.id)
    const traceRecords: ActTraceRecord[] = []
    for (const record of records)
      if (selected.has(record.ref.id)) traceRecords.push(await project(record))
    return {
      sessionId: this.sessionId,
      turnId,
      automatic: request.automatic === true || undefined,
      history: request.automatic === true ? decoded?.history : undefined,
      historySchedule: request.automatic === true ? request.historySchedule : undefined,
      dispatched: decoded?.dispatched,
      runId: request.runId,
      // 自动整理原始审计从 1 编号，公开追踪与工作回合统一从 0 开始。
      turn: request.automatic === true ? request.turn - 1 : request.turn,
      repair: request.repair,
      timing: {
        observationMs: toNullable(request.preparation?.observationMs),
        contextMs: toNullable(request.preparation?.contextMs),
        modelMs: toNullable(decoded?.timing?.modelMs),
        firstTextMs: toNullable(decoded?.timing?.firstTextMs),
      },
      modelAccounting: accounting,
      request: requestTrace,
      requestSummary,
      response: responseTrace,
      decision: decisionTrace,
      records: traceRecords,
      executions: summaries,
      observation: { registration, run },
      agents,
      invocations: projectedInvocations,
      nextTurnId: toNullable(next?.ref.id),
      snapshotVersion: snapshot!.version,
      gaps: [...new Set(gaps)],
    }
  }
}
