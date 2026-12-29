import type { ContextCompletionResult } from '@velaros-ai/context'
import { isNull, optionalWhen, sha256Hex, waitWithSignal } from '@velaros-ai/core'
import { Log } from '@velaros-ai/core'
import { isFalse, isUndefined } from '@velaros-ai/core'
import { isEmpty, isObject, isString } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import { TimerScope } from '@velaros-ai/core/utils/TimerScope'
import {
  type ModelContextStatus,
  type ModelHistoryMessage,
  modelRequestEncoder,
  type ModelToolCall,
  type ModelTurnDelta,
  type ModelTurnRequest,
} from '@velaros-ai/kernel'
import {
  type CompiledModelRequest,
  createProviderRequestCompiler,
  modelProviderRetry,
} from '@velaros-ai/model'

import type { ActLoopOptions, ActRunServiceOptions, ActTurnDecoder } from '../contract/requires.js'
import type {
  ActComposedFrame,
  ActDecodedTurn,
  ActImage,
  ActInput,
  ActRunEvent,
} from '../types/act.js'
import type { ActRequestPrefix, ActRequestTranscript } from '../types/runtime.js'
import { sessionCacheKey } from '../utils/cache-key.js'
import { framedRequest, remainingFrameImages, requestChars } from '../utils/frame-prompt.js'
import { boundedModelStream, transportRetryDelay } from '../utils/model-stream.js'
import { prompt } from '../utils/prompts.generated.js'
import { AgentTuning, ContextPlanTuning } from '../utils/tuning.js'

import { ContextPlanner } from './ContextPlanner.js'
import { userImageUploads } from './UserImageUploads.js'

/** 唯一模型回合推进器，由运行服务持有。 */
export interface ActLoopApi {
  /** 推进一次输入，暂停或终止时返回。 */
  submit(input: string | ActInput, signal?: AbortSignal): AsyncIterable<ActRunEvent>
  /** 使用当前运行的校准、窗口与输出预留，核对候选上下文，不调用模型。 */
  validateContext(request: ModelTurnRequest, signal: AbortSignal): Promise<void>
  /** 恢复同模型上一笔已接纳的字节计量。 */
  restoreMeasurement(bytes: number, inputTokens: number): void
  /** 取消当前运行。 */
  cancel(): void
}

export class ActLoop implements ActLoopApi {
  private controller?: AbortController
  private completionFeedback?: ContextCompletionResult
  private readonly policy
  private readonly compiler = createProviderRequestCompiler()
  private readonly planner
  private cache: ModelContextStatus['cache']
  private stallBase?: number
  private silentTurns = 0
  private respondingToGuidance = false
  public constructor(
    private readonly options: ActLoopOptions & Pick<ActRunServiceOptions, 'sessionId'>,
    private readonly prefix: ActRequestPrefix
  ) {
    this.policy = {
      foldTurns: ContextPlanTuning.foldTurns,
      boundaryTurns: ContextPlanTuning.boundaryTurns,
      minTurns: ContextPlanTuning.minTurns,
      windowTokens: ContextPlanTuning.windowTokens,
      compactRatio: ContextPlanTuning.compactRatio,
      retainedFrameRatio: ContextPlanTuning.retainedFrameRatio,
      recoveryAttempts: ContextPlanTuning.recoveryAttempts,
      ...options.frames.policy,
    }
    const {
      foldTurns,
      boundaryTurns,
      minTurns,
      windowTokens,
      compactRatio,
      recoveryAttempts,
      retainedFrameRatio,
    } = this.policy
    if (
      ![foldTurns, boundaryTurns, minTurns, windowTokens, recoveryAttempts].every((value) =>
        Number.isSafeInteger(value)
      ) ||
      !(
        foldTurns >= 1 &&
        foldTurns < minTurns &&
        minTurns <= boundaryTurns &&
        boundaryTurns <= 64
      ) ||
      windowTokens < 1024 ||
      !Number.isFinite(compactRatio) ||
      compactRatio <= 0 ||
      compactRatio > 1 ||
      !Number.isFinite(retainedFrameRatio) ||
      retainedFrameRatio < 0 ||
      retainedFrameRatio > 1 ||
      recoveryAttempts < 1 ||
      recoveryAttempts > 4
    )
      throw new AppError('VALIDATION', '上下文容量策略无效')
    this.planner = new ContextPlanner({ foldTurns, minTurns })
    if (prefix.recovery?.modelId !== options.model.id)
      prefix.recovery = { modelId: options.model.id, accepted: 0, increases: [] }
    for (const value of Object.values(options.limits))
      if (!Number.isSafeInteger(value) || value < 1)
        throw new AppError('VALIDATION', '运行预算必须是正整数')
    for (const value of Object.values(options.model.limits))
      if (!Number.isSafeInteger(value) || value < 1)
        throw new AppError('VALIDATION', '模型必须声明有效窗口限制')
  }

  public async validateContext(request: ModelTurnRequest, signal: AbortSignal): Promise<void> {
    const validationSignal = this.controller
      ? AbortSignal.any([signal, this.controller.signal])
      : signal
    validationSignal.throwIfAborted()
    const compiled = await waitWithSignal(
      this.compiler.compileModelTurn(
        request,
        this.options.model,
        this.options.limits.safetyTokens,
        this.planner.calibration()
      ),
      validationSignal
    )
    if (!compiled.okToSend || compiled.estimate.tokens > this.capacity().window)
      throw new AppError('CONTEXT_BUDGET', '候选上下文超过当前运行的模型输入窗口')
  }

  public restoreMeasurement(bytes: number, inputTokens: number): void {
    this.planner.measure({ text: bytes, images: 0 }, inputTokens)
  }

  public cancel(): void {
    this.controller?.abort()
  }

  public async *submit(input: string | ActInput, signal?: AbortSignal): AsyncIterable<ActRunEvent> {
    if (this.controller) throw new AppError('CONFLICT', '这个会话已有活动运行')
    this.silentTurns = 0
    const controller = new AbortController()
    this.controller = controller
    const cancel = (): void => controller.abort(signal?.reason)
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    const timers = new TimerScope({ name: 'ActLoop' })
    // 主线续跑：墙钟上限第一次到点只标记，下一轮边界封段续跑；再过一个周期仍没走到轮边界，
    // 说明这一轮卡住了（估算、工具或交互不返回），照旧取消。其余运行到点即取消
    let renewDue = false
    let clock: ReturnType<TimerScope['after']>
    const armClock = () =>
      timers.after(this.options.limits.timeoutMs, () => {
        if (!this.options.frames.renew || renewDue) cancel()
        else {
          renewDue = true
          clock = armClock()
        }
      })
    clock = armClock()
    const runId = this.options.control?.runId ?? crypto.randomUUID()
    this.completionFeedback = undefined
    let completionAttempts = 0
    let previousPromptIds: readonly string[] = []
    let terminal: Optional<'completed' | 'cancelled' | 'failed' | 'context-blocked'>
    let heartbeat: Optional<ReturnType<TimerScope['every']>>
    let renewal: Optional<Promise<void>>
    let ownsView = false
    let yielded = false
    try {
      controller.signal.throwIfAborted()
      const inputValue = isString(input) ? { text: input } : input
      if (
        !inputValue ||
        !isObject(inputValue) ||
        (!isUndefined(inputValue.text) && !isString(inputValue.text)) ||
        (!inputValue.text && !inputValue.images?.length && !inputValue.files?.length)
      )
        throw new AppError('VALIDATION', '输入需要文字、文件引用或图片')
      if (!isUndefined(inputValue.task) && !['continue', 'new'].includes(inputValue.task))
        throw new AppError('VALIDATION', '任务模式无效')
      const images = inputValue.images ?? []
      userImageUploads.validate(images)
      const user = await this.options.context.ingest(
        {
          text:
            inputValue.text ??
            (inputValue.images?.length
              ? prompt(this.options.promptLanguage, 'input.images.placeholder')
              : ''),
          files: inputValue.files,
        },
        controller.signal
      )
      await userImageUploads.archive(this.options.context, user.ref, images, controller.signal)
      await this.options.view.begin(user.ref, controller.signal, inputValue.task ?? 'continue')
      ownsView = true
      let content = await this.options.context.readInput(user.ref)
      let text = content.text
      while (text.length < content.totalChars) {
        controller.signal.throwIfAborted()
        content = await this.options.context.readInput(user.ref, { offset: text.length })
        if (!content.text) throw new AppError('PROTOCOL', '已接受的输入原文读取未推进')
        text += content.text
      }
      yield {
        type: 'input',
        runId,
        ref: user.ref,
        inputId: inputValue.inputId,
        source: 'submit',
        text,
        origin: inputValue.origin,
      }
      let inputApplied = false
      heartbeat = timers.every(
        Math.max(1, Math.floor(this.options.view.limits.leaseMs / 3)),
        () => {
          if (renewal || controller.signal.aborted) return
          renewal = this.options.view
            .renew(controller.signal)
            .catch((error) => controller.abort(error))
            .finally(() => {
              renewal = undefined
            })
        }
      )
      let sinceRenewal = 0
      // 仅在本次输入内比较完整提交。模型调用 ID、说明文字不代表新的操作。
      let previousSubmission: string | undefined
      let repeatedSubmission = false
      this.stallBase = undefined
      turns: for (
        let turn = 0;
        this.options.frames.renew || turn < this.options.limits.turns;
        turn++
      ) {
        controller.signal.throwIfAborted()
        if (this.options.frames.renew && (renewDue || sinceRenewal >= this.options.limits.turns)) {
          const cause = renewDue ? ('clock' as const) : ('turns' as const)
          renewDue = false
          sinceRenewal = 0
          await this.options.frames.renew(this.capacity().budget, controller.signal)
          clock.cancel()
          clock = armClock()
          yield { type: 'renewed', runId, cause }
        }
        sinceRenewal++
        const guidance = this.options.control?.pending()
        await this.options.control?.beforeTurn(controller.signal)
        const preparationStarted = performance.now()
        const preparationSignal = this.options.control?.turnSignal()
        const prepared = await this.options.frames.prepare(
          controller.signal,
          preparationSignal,
          this.options.control?.pending()
        )
        // 观察等待期间到达的引导先合入本轮，不重做已完成的采集。
        if (preparationSignal?.aborted) await this.options.control?.beforeTurn(controller.signal)
        // beforeTurn 也可能恢复尚未送达的用户引导。一个请求合并回应本轮全部新增输入。
        this.respondingToGuidance = Boolean(
          this.options.progressUpdates && this.options.control?.pending()
        )
        if (guidance || preparationSignal?.aborted || this.respondingToGuidance) {
          previousSubmission = undefined
          repeatedSubmission = false
          this.stallBase = undefined
          this.silentTurns = 0
        }
        const observationMs = performance.now() - preparationStarted
        const projectionStarted = performance.now()
        const decoder = this.options.protocol.open()
        let frame: Nullable<ActComposedFrame> = null
        for (let refresh = 0; refresh < 3; refresh++)
          try {
            frame = await waitWithSignal(this.frame(controller.signal, decoder), controller.signal)
            break
          } catch (error) {
            if (!controller.signal.aborted && this.options.control?.pending()) continue turns
            if ((error as { code?: string }).code !== 'STALE_VIEW' || refresh === 2) throw error
          }
        if (!frame) {
          terminal = 'context-blocked'
          yield { type: 'state', runId, status: 'context_blocked' }
          return
        }
        // 暂停而不是结束：任务保留，用户的下一条输入继续同一个任务
        if (frame.repeatedSteps >= ContextPlanTuning.stallPause) {
          yield {
            type: 'stalled',
            runId,
            repeatedSteps: frame.repeatedSteps,
            message: `连续 ${frame.repeatedSteps} 步没有进展（程序、输出、证据和计划都没变），已暂停。回复任意内容即可让它换个办法继续。`,
          }
          yielded = true
          yield { type: 'state', runId, status: 'waiting' }
          return
        }
        let compiled: CompiledModelRequest = frame
        let protocolRepair = false
        let repeatRepair = false
        const contextMs = performance.now() - projectionStarted
        let decoded: Optional<ActDecodedTurn>
        let acceptedTurnId = ''
        let acceptedCalls: readonly ModelToolCall[] = []
        let acceptedInputTokens: Optional<number>
        let acceptedText = ''
        let acceptedResponseRef: Optional<{ sessionId: string; id: string }>
        let providerRetries = 0
        let truncations = 0
        let outputFallbacks = 0
        let outputCeiling = Number.MAX_SAFE_INTEGER
        let initialRequest = frame.request
        let initialOutputTokens = initialRequest.outputTokens
        const outputTiers = [initialOutputTokens]
        let outputTier = 0
        let baseProtocol = initialRequest.protocol || decoder.instructions
        const retryPrompt = () =>
          truncations > 1
            ? ('frame.truncated.minimal' as const)
            : ('frame.truncated.retry' as const)
        const protocolForOutput = (tokens: number, truncated: boolean) => {
          const base =
            initialOutputTokens === tokens
              ? baseProtocol
              : baseProtocol.replace(
                  prompt(this.options.promptLanguage, 'frame.output.limit', initialOutputTokens),
                  prompt(this.options.promptLanguage, 'frame.output.limit', tokens)
                )
          return truncated ? prompt(this.options.promptLanguage, retryPrompt(), base, tokens) : base
        }
        const compileOutput = (tokens: number, truncated: boolean) =>
          waitWithSignal(
            this.compiler.compileModelTurn(
              {
                ...initialRequest,
                outputTokens: tokens,
                protocol: protocolForOutput(tokens, truncated),
                contextStatus: initialRequest.contextStatus
                  ? { ...initialRequest.contextStatus, outputReserve: tokens }
                  : undefined,
              },
              this.options.model,
              this.options.limits.safetyTokens,
              this.planner.calibration()
            ),
            controller.signal
          )
        const requestRepairs =
          Math.max(2, this.policy.recoveryAttempts) +
          AgentTuning.providerRetries +
          AgentTuning.truncationRetries +
          AgentTuning.outputLimitRetries
        for (let repair = 0; repair <= requestRepairs; repair++) {
          const recovery = repair - providerRetries - truncations - outputFallbacks
          decoder.reset()
          const taskId = (await this.options.view.inspect())?.id
          if (!taskId) throw new AppError('MODEL_REQUEST_TASK', '模型调用没有活动任务身份')
          const budgetRequest = { taskId, requestId: crypto.randomUUID() }
          compiled = {
            ...compiled,
            request: { ...compiled.request, budgetRequestId: budgetRequest.requestId },
          }
          const reservedTokens = compiled.estimate.tokens + compiled.request.outputTokens
          try {
            await this.options.view.reserveModel('main', reservedTokens, budgetRequest)
          } catch (error) {
            if ((error as { code?: string }).code !== 'MODEL_BUDGET') throw error
            yielded = true
            yield {
              type: 'state',
              runId,
              status: 'waiting',
              pause: { kind: 'usage-limit', message: '任务的模型用量已到上限，已暂停。' },
            }
            return
          }
          let dispatched = false
          try {
            const promptIds = [...frame.promptIds]
            if (protocolRepair) promptIds.push('frame.repair.retry')
            else if (truncations) promptIds.push(retryPrompt())
            // 只记录同源文本字节，不能把准入估算（可能已缩小）当作下一轮的原始计量。
            const textBytes =
              compiled.estimate.precision === 'estimate' &&
              !compiled.estimate.calibration &&
              compiled.estimate.composition?.unit === 'utf8-bytes' &&
              compiled.estimate.composition.total === compiled.measured.text
                ? compiled.measured.text
                : undefined
            const auditPayload = {
              prompts: {
                language: compiled.request.promptLanguage ?? 'en',
                active: promptIds,
                entered: promptIds.filter((id) => !previousPromptIds.includes(id)),
                exited: previousPromptIds.filter((id) => !promptIds.includes(id)),
              },
              runId,
              turn,
              repair,
              budgetRequest,
              preparation: repair === 0 ? { observationMs, contextMs } : undefined,
              retention: frame.retention,
              requestAudit: compiled.requestAudit,
              textBytes,
              frameRef: frame.frameRef,
              context: compiled.request.contextStatus
                ? {
                    phase: compiled.request.contextStatus.phase,
                    pressure: compiled.request.contextStatus.pressure,
                    inputLimit: compiled.request.contextStatus.inputLimit,
                  }
                : undefined,
            }
            const audit = await this.options.context.append(
              {
                kind: 'audit',
                title: 'model-request',
                body: JSON.stringify(auditPayload),
                sources: [
                  ...(prepared?.sources ?? []),
                  ...(frame.frameRef ? [frame.frameRef] : []),
                ],
              },
              controller.signal
            )
            previousPromptIds = promptIds
            await this.options.control?.applied?.(audit.ref.id, controller.signal)
            if (!inputApplied) {
              yield {
                type: 'input-applied',
                runId,
                ref: user.ref,
                inputId: inputValue.inputId,
                turnId: audit.ref.id,
              }
              inputApplied = true
            }
            yield { type: 'turn', runId, turnId: audit.ref.id }
            yield { type: 'state', runId, status: 'thinking' }
            let finish: Optional<Extract<ModelTurnDelta, { type: 'finish' }>>
            let rejectedTool: Optional<{ error: unknown; timer: ReturnType<TimerScope['after']> }>
            let trailing = 0
            let received = ''
            const calls: ModelToolCall[] = []
            const rawResponse = (): string =>
              !isEmpty(calls) ? JSON.stringify({ text: received, calls }) : received
            let continuation: Optional<Extract<ModelTurnDelta, { type: 'continuation' }>['value']>
            let responseRef: Optional<{ sessionId: string; id: string }>
            let usage: Optional<Omit<Extract<ModelTurnDelta, { type: 'usage' }>, 'type'>>
            const attemptController = new AbortController()
            const deadline = this.options.frames.deadline?.()
            const attemptSignal = AbortSignal.any([
              controller.signal,
              attemptController.signal,
              // 引导在响应结束后的安全边界接纳，不取消在途主模型请求。
              ...(deadline ? [AbortSignal.timeout(Math.max(1, deadline - Date.now()))] : []),
            ])
            const modelStarted = performance.now()
            let firstTextMs: Nullable<number> = null
            let modelMs: Nullable<number> = null
            // 当前请求没有回报时保持未知，不能把更早请求的缓存用量投影成上次事实。
            this.cache = undefined
            try {
              attemptSignal.throwIfAborted()
              for await (const delta of boundedModelStream(
                this.options.model,
                compiled.request,
                attemptSignal,
                async () => {
                  await this.options.view.dispatchModel(budgetRequest)
                  dispatched = true
                },
                async (received) => {
                  usage = {
                    inputTokens: received.inputTokens,
                    outputTokens: received.outputTokens,
                    cacheReadTokens: received.cacheReadTokens,
                    cacheWriteTokens: received.cacheWriteTokens,
                  }
                  await this.options.view.recordUsage(
                    received.inputTokens,
                    received.outputTokens,
                    budgetRequest
                  )
                }
              )) {
                if (delta.type !== 'usage') controller.signal.throwIfAborted()
                if (finish) throw new AppError('PROTOCOL', '模型在结束响应后继续发送内容')
                // 校验失败立即停止解码和预览。只收尾部计量及终态，绝不接纳后续操作。
                if (rejectedTool && delta.type !== 'usage' && delta.type !== 'finish') {
                  if (delta.type === 'error' || ++trailing >= AgentTuning.rejectionDrainEvents)
                    throw rejectedTool.error
                  continue
                }
                if (delta.type === 'error')
                  throw AppError.withFields(
                    delta.code === 'context-limit'
                      ? 'CONTEXT_BUDGET'
                      : delta.code === 'output-limit'
                        ? 'MODEL_OUTPUT_LIMIT'
                        : 'MODEL_PROVIDER',
                    delta.message,
                    {
                      retryAfterMs: delta.retryAfterMs,
                      maxRetries: delta.maxRetries,
                      rateLimited:
                        delta.httpStatus === 429 ||
                        /\bTPM \(Tokens Per Minute\) limit\b/iu.test(delta.message),
                    }
                  )
                if (delta.type === 'usage') {
                  // 字节计量使用整笔用量作为文本上界，不从实测值猜减图片或密文成本。
                  // 后续准入仍独立预留两者；已由驱动校准的估算不回灌为字节样本。
                  if (textBytes) this.restoreMeasurement(textBytes, delta.inputTokens)
                  else if (
                    !compiled.estimate.calibration &&
                    compiled.estimate.precision === 'estimate'
                  )
                    this.planner.measure(compiled.measured, delta.inputTokens)
                  if (!isUndefined(delta.cacheReadTokens) || !isUndefined(delta.cacheWriteTokens)) {
                    const summary: { readTokens?: number; writeTokens?: number } = {}
                    if (!isUndefined(delta.cacheReadTokens))
                      summary.readTokens = delta.cacheReadTokens
                    if (!isUndefined(delta.cacheWriteTokens))
                      summary.writeTokens = delta.cacheWriteTokens
                    this.cache = summary
                  }
                  // 供应商报告了前缀缓存的读写才带上，宿主据此按缓存价算钱
                  const cache: { cacheReadTokens?: number; cacheWriteTokens?: number } = {}
                  if (!isUndefined(delta.cacheReadTokens))
                    cache.cacheReadTokens = delta.cacheReadTokens
                  if (!isUndefined(delta.cacheWriteTokens))
                    cache.cacheWriteTokens = delta.cacheWriteTokens
                  usage = {
                    inputTokens: delta.inputTokens,
                    outputTokens: delta.outputTokens,
                    ...cache,
                  }
                  yield {
                    type: 'usage',
                    runId,
                    requestId: `${runId}:${audit.ref.id}`,
                    inputTokens: delta.inputTokens,
                    outputTokens: delta.outputTokens,
                    ...cache,
                  }
                }
                if (delta.type === 'reasoning' && !isEmpty(delta.text))
                  yield { type: 'reasoning', runId, text: delta.text }
                if (delta.type === 'continuation') {
                  if (continuation) throw new AppError('PROTOCOL', '模型重复返回延续状态')
                  continuation = delta.value
                }
                if (delta.type === 'text') {
                  if (isNull(firstTextMs) && !isEmpty(delta.text))
                    firstTextMs = performance.now() - modelStarted
                  received += delta.text
                  for (const preview of decoder.push(delta.text)) yield { ...preview, runId }
                }
                if (delta.type === 'tool-call') {
                  calls.push(delta.value)
                  if (!decoder.acceptTool)
                    throw new AppError('PROTOCOL', '当前协议没有声明原生工具')
                  if (isNull(firstTextMs)) firstTextMs = performance.now() - modelStarted
                  let previews
                  try {
                    previews = decoder.acceptTool(delta.value)
                  } catch (error) {
                    rejectedTool = {
                      error,
                      timer: timers.after(AgentTuning.rejectionDrainMs, () =>
                        attemptController.abort(error)
                      ),
                    }
                    continue
                  }
                  for (const preview of previews) yield { ...preview, runId }
                }
                if (delta.type === 'finish') {
                  finish = delta
                  if (rejectedTool) break
                }
              }
              modelMs = performance.now() - modelStarted
              if (rejectedTool && finish?.reason !== 'length') throw rejectedTool.error
              if (!finish)
                throw AppError.withFields(
                  'MODEL_PROVIDER',
                  '模型连接中断，未收到结束标记，程序没有执行',
                  { retryAfterMs: AgentTuning.streamRetryDelayMs }
                )
              if (finish.reason === 'length')
                throw new AppError('MODEL_TRUNCATED', '模型输出达到长度上限，程序没有执行')
              if (!received && isEmpty(calls))
                throw new AppError('MODEL_EMPTY', '模型返回为空，程序没有执行')
              // 引导仅排入下一轮；完整响应仍接纳，显式取消由运行信号处理。
              const candidate = decoder.finish()
              const submission = isUndefined(candidate.submission)
                ? undefined
                : JSON.stringify(candidate.submission)
              // 已执行两次且整帧证据未变时，第三次相同操作不再派发。后台工作和新的引导仍需重新观察。
              if (
                submission &&
                repeatedSubmission &&
                submission === previousSubmission &&
                frame.repeatedSteps > 0 &&
                !frame.observed &&
                !this.options.execution.pending() &&
                !this.options.control?.pending()
              )
                throw new AppError(
                  'REPEATED_SUBMISSION',
                  `REPEATED_SUBMISSION: ${prompt('en', 'context.status.stall')}`
                )
              decoded = candidate
              repeatedSubmission = Boolean(submission && submission === previousSubmission)
              previousSubmission = submission
              for (const preview of decoded.events) yield { ...preview, runId }
              // 先保存完整状态，再让已接受响应引用它；中断或协议拒绝都不能使状态进入历史。
              const continuationRecord = continuation
                ? await this.options.context.append(
                    {
                      kind: 'audit',
                      title: 'model-continuation',
                      body: JSON.stringify(continuation),
                      sources: [audit.ref],
                    },
                    controller.signal
                  )
                : undefined
              const accepted = await this.options.context.append(
                {
                  kind: 'assistant',
                  body: rawResponse(),
                  sources: [audit.ref, ...(continuationRecord ? [continuationRecord.ref] : [])],
                },
                controller.signal
              )
              responseRef = accepted.ref
              await this.options.context.append(
                {
                  kind: 'audit',
                  title: 'model-response',
                  body: JSON.stringify({
                    runId,
                    turnId: audit.ref.id,
                    dispatched,
                    status: 'accepted',
                    timing: { modelMs, firstTextMs },
                    finish,
                    usage,
                    rawRef: responseRef,
                    decoded: {
                      message: decoded.message,
                      done: decoded.done,
                      completion: decoded.completion,
                      submission: decoded.submission,
                    },
                  }),
                  sources: [audit.ref, responseRef],
                },
                controller.signal
              )
              acceptedTurnId = `${audit.ref.id}:${accepted.ref.id}`
              acceptedCalls = calls
              acceptedInputTokens = usage?.inputTokens
              acceptedText = received
              acceptedResponseRef = accepted.ref
              // 接纳后才推进前缀；截掉临时尾部也不能丢掉此前观察的授权边界。
              // 图片仍在投影授权集合内时沿用稳定出线，下一帧仅追加新图片；过期后退回纯文本基线。
              // 两份基线都受逻辑历史核对与独立历史预算约束，不能通过保留前缀延长附件寿命。
              const layout = modelRequestEncoder.layout(compiled.request)
              if (frame.retainFrames) {
                const status = compiled.request.contextStatus
                const journal = frame.journal
                const complete = Boolean(
                  journal?.append &&
                    !protocolRepair &&
                    status?.automaticHistory &&
                    !status.overload &&
                    !status.stall
                )
                const sent = complete
                  ? layout.messages
                  : layout.messages.slice(0, layout.retainablePrefixLength)
                const transcript = {
                  requestId: audit.ref.id,
                  journal:
                    journal && (complete || journal.inherited || journal.continued)
                      ? {
                          scope: journal.scope,
                          observationScope: complete ? journal.observationScope : journal.inherited,
                          complete,
                        }
                      : undefined,
                  logical: frame.logical,
                  sent,
                  positions: frame.positions,
                  body: frame.body,
                  images: frame.images,
                }
                if (
                  sent.some(
                    (message) =>
                      message.role === 'user' &&
                      !isString(message.content) &&
                      message.content.some((part) => part.type === 'image')
                  )
                )
                  this.prefix.visualTranscript = transcript
                else {
                  this.prefix.transcript = transcript
                  this.prefix.visualTranscript = undefined
                }
              }
              const recovery = this.prefix.recovery!
              if (frame.retained && !isUndefined(recovery.tokens)) {
                const increase = compiled.estimate.tokens - recovery.tokens
                if (increase > 0)
                  recovery.increases = [...recovery.increases, increase].slice(
                    -ContextPlanTuning.growthSamples
                  )
              }
              recovery.tokens = compiled.estimate.tokens
              recovery.accepted++
              if (frame.retention.rebuild) recovery.rebuiltAt = recovery.accepted
              yield {
                type: 'accepted',
                runId,
                turnId: audit.ref.id,
                text: decoded.message,
                ref: accepted.ref,
              }
              break
            } catch (error) {
              modelMs ??= performance.now() - modelStarted
              // 即使接收被取消，也保存已经收到的原始字节；这些内容不授权执行。
              if (!responseRef)
                responseRef = (
                  await this.options.context.append({
                    kind: 'audit',
                    title: 'model-response-raw',
                    body: rawResponse(),
                    sources: [audit.ref],
                  })
                ).ref
              await this.options.context.append({
                kind: 'audit',
                title: 'model-response',
                body: JSON.stringify({
                  runId,
                  turnId: audit.ref.id,
                  dispatched,
                  status: 'rejected',
                  timing: { modelMs, firstTextMs },
                  finish,
                  usage,
                  rawRef: responseRef,
                  error: {
                    message: error instanceof Error ? error.message : String(error),
                    code: (error as { code?: string }).code,
                  },
                }),
                sources: [audit.ref, responseRef],
              })
              yield {
                type: 'rejected',
                runId,
                turnId: audit.ref.id,
                message: error instanceof Error ? error.message : String(error),
              }
              if (!controller.signal.aborted && this.options.control?.pending()) continue turns
              if (
                !controller.signal.aborted &&
                (error as { code?: string }).code === 'MODEL_OUTPUT_LIMIT'
              ) {
                if (outputTier <= 0 || outputFallbacks >= AgentTuning.outputLimitRetries)
                  throw error
                const rejectedOutput = compiled.request.outputTokens
                const fallbackOutput = outputTiers[--outputTier]!
                outputFallbacks++
                outputCeiling = Math.min(outputCeiling, fallbackOutput)
                await this.options.context.append(
                  {
                    kind: 'event',
                    title: 'model-output-limit-fallback',
                    body: JSON.stringify({
                      turnId: audit.ref.id,
                      rejectedOutput,
                      fallbackOutput,
                      attempt: outputFallbacks,
                      executed: false,
                      strategy: retryPrompt(),
                    }),
                  },
                  controller.signal
                )
                yield {
                  type: 'model-retry',
                  reason: 'output-limit',
                  runId,
                  turnId: audit.ref.id,
                  message: `服务商拒绝过大的输出上限（${rejectedOutput} token），已退回 ${fallbackOutput} token 重试`,
                  attempt: outputFallbacks,
                  maxAttempts: AgentTuning.outputLimitRetries,
                }
                compiled = await compileOutput(fallbackOutput, truncations > 0)
                if (!compiled.okToSend || compiled.estimate.tokens > this.capacity().window)
                  throw new AppError('CONTEXT_BUDGET', '输出上限回退请求超过上下文预算')
                continue
              }
              if (
                !controller.signal.aborted &&
                (error as { code?: string }).code === 'MODEL_TRUNCATED'
              ) {
                truncations++
                if (truncations >= AgentTuning.truncationRetries) {
                  await this.options.context.append(
                    {
                      kind: 'event',
                      title: 'model-truncated',
                      body: JSON.stringify({
                        turnId: audit.ref.id,
                        attempt: truncations,
                        outputTokens: compiled.request.outputTokens,
                        executed: false,
                        paused: true,
                      }),
                    },
                    controller.signal
                  )
                  yielded = true
                  yield {
                    type: 'state',
                    runId,
                    status: 'waiting',
                    pause: {
                      kind: 'output-limit',
                      message: `模型输出达到长度上限，连续 ${truncations} 次被截断。本轮程序未执行，已暂停。回复“继续”可从上次已确认的结果继续。`,
                    },
                  }
                  return
                }
                protocolRepair = false
                const currentOutput = compiled.request.outputTokens
                const maxOutput = Math.min(
                  this.options.model.limits.outputTokens,
                  this.options.model.limits.contextTokens -
                    compiled.estimate.tokens -
                    this.options.limits.safetyTokens,
                  outputCeiling
                )
                let nextOutput = Math.min(currentOutput * 2, Math.max(1, maxOutput))
                let nextCompiled = await compileOutput(nextOutput, true)
                if (!nextCompiled.okToSend && nextOutput > currentOutput) {
                  const tighter = Math.max(
                    currentOutput,
                    this.options.model.limits.contextTokens -
                      nextCompiled.estimate.tokens -
                      this.options.limits.safetyTokens
                  )
                  nextOutput = Math.min(nextOutput, tighter)
                  nextCompiled = await compileOutput(nextOutput, true)
                }
                if (nextOutput > currentOutput) {
                  outputTiers.push(nextOutput)
                  outputTier = outputTiers.length - 1
                }
                compiled = nextCompiled
                await this.options.context.append(
                  {
                    kind: 'event',
                    title: 'model-truncated',
                    body: JSON.stringify({
                      turnId: audit.ref.id,
                      attempt: truncations,
                      outputTokens: compiled.request.outputTokens,
                      executed: false,
                      strategy: retryPrompt(),
                    }),
                  },
                  controller.signal
                )
                yield {
                  type: 'model-retry',
                  reason: 'output-limit',
                  runId,
                  turnId: audit.ref.id,
                  message:
                    compiled.request.outputTokens > currentOutput
                      ? `模型输出达到长度上限，程序没有执行；正在把本次输出上限提高到 ${compiled.request.outputTokens} token 并要求模型拆小后重新提交`
                      : '模型输出达到长度上限，程序没有执行；正在要求模型把程序拆小后重新提交',
                  attempt: truncations,
                  maxAttempts: AgentTuning.truncationRetries,
                }
                if (!compiled.okToSend || compiled.estimate.tokens > this.capacity().window)
                  throw new AppError('CONTEXT_BUDGET', '截断重试请求超过上下文预算')
                continue
              }
              const {
                retryAfterMs: retryDelay,
                maxRetries,
                rateLimited = false,
              } = error as {
                rateLimited?: boolean
                retryAfterMs?: number
                maxRetries?: number
              }
              const retryLimit = Math.min(
                rateLimited ? AgentTuning.rateLimitRetries : AgentTuning.providerRetries,
                maxRetries ?? AgentTuning.providerRetries
              )
              if (
                !attemptSignal.aborted &&
                (error as { code?: string }).code === 'MODEL_PROVIDER' &&
                Number.isFinite(retryDelay) &&
                retryDelay! >= 0 &&
                providerRetries < retryLimit
              ) {
                // 此响应尚未被接受，没有任何脚本被派发；每次重新请求继续计入预算和追踪。
                const delayMs = transportRetryDelay(providerRetries, retryDelay!, rateLimited)
                const retry = { at: Date.now() + delayMs, rateLimited }
                const attempt = ++providerRetries
                await this.options.context.append(
                  {
                    kind: 'event',
                    title: 'model-retry',
                    body: JSON.stringify({
                      turnId: audit.ref.id,
                      attempt,
                      executed: false,
                      delayMs,
                      retry,
                    }),
                  },
                  controller.signal
                )
                if (!attemptSignal.aborted)
                  yield {
                    type: 'model-retry',
                    reason: 'transport',
                    retry,
                    runId,
                    turnId: audit.ref.id,
                    message: error instanceof Error ? error.message : String(error),
                    attempt,
                    maxAttempts: retryLimit,
                  }
                await modelProviderRetry.wait(Math.max(0, retry.at - Date.now()), attemptSignal)
                continue
              }
              if (
                !controller.signal.aborted &&
                (error as { code?: string }).code === 'CONTEXT_BUDGET' &&
                recovery < this.policy.recoveryAttempts
              ) {
                // 实际超窗说明校准偏小：回到原始估算、封段后重组，再不行就用恢复窗口；保留的旧帧一并放弃
                this.planner.rejected()
                this.prefix.transcript = undefined
                this.prefix.visualTranscript = undefined
                const repaired = await this.frame(controller.signal, decoder, {
                  provider: true,
                  recovery: recovery > 0,
                })
                if (!repaired) throw error
                frame = repaired
                compiled = repaired
                // 后续截断或输出回退只能从已恢复的上下文出发，不能重新引入服务商拒绝的旧帧。
                initialRequest = repaired.request
                initialOutputTokens = initialRequest.outputTokens
                baseProtocol = initialRequest.protocol || decoder.instructions
                outputTiers.splice(0, outputTiers.length, initialOutputTokens)
                outputTier = 0
                protocolRepair = false
                continue
              }
              const repeated = error instanceof AppError && error.code === 'REPEATED_SUBMISSION'
              if (controller.signal.aborted) throw error
              if (repeated && (repeatRepair || recovery >= 2)) {
                yield {
                  type: 'stalled',
                  runId,
                  repeatedSteps: frame.repeatedSteps,
                  message: error.message,
                }
                yielded = true
                yield { type: 'state', runId, status: 'waiting' }
                return
              }
              if (
                !repeated &&
                ((error as { code?: string }).code !== 'SCRIPT_PROTOCOL' || recovery >= 2)
              )
                throw error
              if (repeated) repeatRepair = true
              const message = error instanceof Error ? error.message : String(error)
              await this.options.context.append(
                {
                  kind: 'event',
                  title: repeated ? 'repeat-rejected' : 'protocol-rejected',
                  body: JSON.stringify({ frame: audit.ref.id, executed: false, message }),
                },
                controller.signal
              )
              if (!repeated)
                yield { type: 'error', runId, message: `协议未通过，正在修复：${message}` }
              protocolRepair = true
              compiled = await waitWithSignal(
                this.compiler.compileModelTurn(
                  {
                    ...frame.request,
                    protocol: prompt(
                      this.options.promptLanguage,
                      'frame.repair.retry',
                      frame.request.protocol || decoder.instructions,
                      message.slice(0, 4000)
                    ),
                  },
                  this.options.model,
                  this.options.limits.safetyTokens,
                  this.planner.calibration()
                ),
                controller.signal
              )
              if (!compiled.okToSend || compiled.estimate.tokens > this.capacity().window)
                throw new AppError('CONTEXT_BUDGET', '协议修复请求超过上下文预算')
            } finally {
              rejectedTool?.timer.cancel()
              attemptController.abort()
            }
          } finally {
            if (!dispatched)
              await this.options.view.releaseModel('main', reservedTokens, budgetRequest, true)
          }
        }
        // 已接受响应的程序必须派发；追加引导只影响下一次决策。
        if (!decoded) throw new AppError('PROTOCOL', '没有可接受的完整响应')
        await this.options.frames.acknowledge(compiled.request, controller.signal)
        // 只按接纳后的整轮正文计数。脚本、工具数量、预览和失败重发均不单独计数。
        if (this.options.progressUpdates) {
          if (decoded.message.trim() || decoded.done) this.silentTurns = 0
          else if (!isUndefined(decoded.submission)) this.silentTurns++
        }
        controller.signal.throwIfAborted()
        this.planner.accept(
          compiled.estimate.tokens,
          frame.segment,
          frame.retained,
          acceptedInputTokens
        )
        const segment = frame.segment
        if (segment) {
          const recovery = this.prefix.recovery!
          const prior = recovery.cache
          const samples =
            prior?.segment === segment.id && prior.revision === segment.revision && frame.retained
              ? prior.samples
              : []
          const read = this.cache?.readTokens
          recovery.cache = {
            segment: segment.id,
            revision: segment.revision,
            samples:
              acceptedInputTokens && !isUndefined(read)
                ? [...samples, { input: acceptedInputTokens, read }].slice(
                    -ContextPlanTuning.cacheSamples
                  )
                : [],
          }
          const status = compiled.request.contextStatus
          if (!decoded.done && status?.phase === 'work' && this.options.frames.prepareHistory) {
            const samples = recovery.cache.samples
            // 复核可能早于超窗。用刚接纳的增长样本，显式水位和不连续的前缀不推迟。
            const growth = this.planner.growth(status.inputLimit, frame.retained)
            const review = status.inputLimit * ContextPlanTuning.cacheReviewRatio
            const safeTurns =
              frame.retained && isUndefined(this.options.frames.policy?.compactRatio)
                ? Math.max(
                    0,
                    Math.min(
                      Math.ceil((review - status.inputTokens) / growth) - 1,
                      Math.floor(status.remainingTokens / growth) - this.policy.minTurns
                    )
                  )
                : 0
            this.options.frames.prepareHistory(status, segment, controller.signal, {
              cacheRatio: samples.length
                ? samples.reduce((n, s) => n + s.read, 0) / samples.reduce((n, s) => n + s.input, 0)
                : undefined,
              cacheSamples: samples.length,
              safeTurns,
            })
          }
        }
        let done = decoded.done
        if (!isUndefined(decoded.submission)) {
          yield { type: 'state', runId, status: 'executing' }
          // 暂停仍取消执行；引导信号仅用于提前结束等待。
          controller.signal.throwIfAborted()
          const success = await this.options.execution.invoke(
            decoded.submission,
            controller.signal,
            acceptedTurnId,
            acceptedCalls,
            this.options.control?.turnSignal()
          )
          let delivery: 'history' | 'dynamic' = 'history'
          if (!isEmpty(acceptedCalls)) {
            if (!isObject(success) || !('results' in success))
              throw new AppError('INVARIANT', '原生工具执行缺少对应回执')
            const exchange = modelRequestEncoder.toolExchange({
              text: acceptedText,
              calls: acceptedCalls,
              results: success.results,
            })
            delivery = success.delivery ?? 'history'
            const record = await this.options.context.append(
              {
                kind: 'audit',
                title: 'model-tool-exchange',
                body: JSON.stringify({ ...exchange, delivery }),
                sources: [acceptedResponseRef!],
              },
              controller.signal
            )
            if (delivery === 'dynamic') {
              if (!this.options.frames.stageDynamicExchange)
                throw new AppError('INVARIANT', '动态工具往返缺少待交付登记端口')
              await this.options.frames.stageDynamicExchange(record.ref, controller.signal)
            }
          }
          if (this.options.control?.pending()) continue turns
          if (isFalse(success) || (isObject(success) && !success.succeeded)) continue
          // 动态往返尚待下一请求交付，不能因既有宿主产物已就绪就跳过这次感知。
          if (delivery === 'dynamic') continue
          if (!done && !isEmpty(acceptedCalls) && this.options.frames.deliveryReady?.()) {
            await this.options.context.append(
              {
                kind: 'audit',
                title: 'execution-completion',
                body: JSON.stringify({ turnId: acceptedTurnId, reason: 'validated-delivery' }),
                sources: [acceptedResponseRef!],
              },
              controller.signal
            )
            done = true
          }
          if (!done) continue
          await this.options.frames.prepare(controller.signal)
          await this.options.view.build(
            {
              maxChars: this.options.limits.projectionChars,
              visibleExecutionIds: await this.options.frames.visibleExecutions(),
            },
            controller.signal
          )
        }
        if (compiled.request.mode === 'maintenance') continue
        if (this.options.execution.pending()) {
          // 新输入只唤醒当前等待；后台执行继续使用运行级信号。
          const waiting = new AbortController()
          const waitSignal = AbortSignal.any([
            controller.signal,
            waiting.signal,
            ...(this.options.control ? [this.options.control.turnSignal()] : []),
          ])
          // 先订阅再核对帧：模型生成期间已经完成的结果不能被其他长任务遮住，
          // 核对期间发生的进展也必须保留。订阅仅属于这次等待，不取消后台任务。
          // 核对帧异步读取期间也可能失败；保存回执，避免未处理的拒绝或吞掉执行错误。
          const progress = this.options.execution.wait(waitSignal).then(
            () => ({ failed: false as const }),
            (error: unknown) => ({
              failed: true as const,
              error,
              cancelled: waitSignal.aborted && error === waitSignal.reason,
            })
          )
          try {
            if (!(await this.options.frames.needsRefresh(compiled.request))) {
              yield { type: 'state', runId, status: 'waiting' }
              const outcome = await progress
              if (outcome.failed) throw outcome.error
            }
          } catch (error) {
            if (
              !controller.signal.aborted &&
              waitSignal.aborted &&
              error === waitSignal.reason &&
              this.options.control?.pending()
            )
              continue turns
            throw error
          } finally {
            waiting.abort()
            await progress
          }
          const settled = await progress
          if (settled.failed && !settled.cancelled) throw settled.error
          continue
        }
        if (
          this.options.control?.pending() ||
          (await this.options.frames.needsRefresh(compiled.request))
        )
          continue
        if (!done) {
          yielded = true
          yield { type: 'state', runId, status: 'waiting' }
          return
        }
        const completionSignal = AbortSignal.any([
          controller.signal,
          ...(this.options.control ? [this.options.control.turnSignal()] : []),
        ])
        let completion: ContextCompletionResult
        try {
          completion =
            (await this.options.frames.completion?.(
              compiled.request,
              completionSignal,
              decoded.completion
            )) ?? (await this.options.view.complete(completionSignal))
        } catch (error) {
          if (
            !controller.signal.aborted &&
            this.options.control?.pending() &&
            (completionSignal.aborted || (error as { code?: string }).code === 'STALE_VIEW')
          )
            continue turns
          throw error
        }
        yield { type: 'completion', runId, ...completion }
        if (!completion.completed) {
          await this.options.context.append(
            { kind: 'event', title: 'completion-blocked', body: JSON.stringify(completion) },
            controller.signal
          )
          this.completionFeedback = completion
          const recovery = completion.recovery ?? 'repair'
          if (
            (recovery === 'repair' || recovery === 'refresh') &&
            completionAttempts++ < this.policy.recoveryAttempts
          )
            continue
          if (recovery === 'input') {
            yielded = true
            yield { type: 'state', runId, status: 'waiting' }
            return
          }
          if (recovery === 'failed') yield { type: 'error', runId, message: completion.reason }
          terminal = recovery === 'capacity' ? 'context-blocked' : 'failed'
          yield {
            type: 'state',
            runId,
            status: terminal === 'context-blocked' ? 'context_blocked' : 'failed',
          }
          return
        }
        terminal = 'completed'
        yield { type: 'state', runId, status: 'completed' }
        return
      }
      throw new AppError('LIMIT', '运行达到回合上限，已保存当前上下文')
    } catch (error) {
      Log.tag('ActRuntime').debug('ActLoop 已进入异常处理或降级分支')
      terminal = controller.signal.aborted
        ? 'cancelled'
        : (error as { code?: string }).code === 'CONTEXT_BUDGET'
          ? 'context-blocked'
          : 'failed'
      yield {
        type: 'error',
        runId,
        message: error instanceof Error ? error.message : String(error),
      }
      yield {
        type: 'state',
        runId,
        status: terminal === 'context-blocked' ? 'context_blocked' : terminal,
      }
    } finally {
      heartbeat?.cancel()
      controller.abort()
      const failures: unknown[] = []
      try {
        try {
          await renewal
        } catch (error) {
          Log.tag('ActRuntime').debug('ActLoop 已进入异常处理或降级分支')
          failures.push(error)
        }
        try {
          await this.options.execution.stop()
        } catch (error) {
          Log.tag('ActRuntime').debug('ActLoop 已进入异常处理或降级分支')
          failures.push(error)
        }
        try {
          await this.options.frames.end?.(!isEmpty(failures) ? 'failed' : terminal)
        } catch (error) {
          Log.tag('ActRuntime').debug('ActLoop 已进入异常处理或降级分支')
          failures.push(error)
        }
        try {
          if (ownsView)
            await this.options.view.end(
              !isEmpty(failures) ? 'failed' : (terminal ?? (yielded ? undefined : 'cancelled'))
            )
        } catch (error) {
          Log.tag('ActRuntime').debug('ActLoop 已进入异常处理或降级分支')
          failures.push(error)
        }
      } finally {
        timers.dispose()
        signal?.removeEventListener('abort', cancel)
        this.controller = undefined
        // 终止后附件授权由下次投影重新给出，不让空闲会话长期持有视觉缓冲。
        if (terminal || !yielded || !isEmpty(failures)) this.prefix.visualTranscript = undefined
      }
      // 主错误已通过事件送达；提前 return 也必须向宿主暴露收尾失败。
      if (!isEmpty(failures)) {
        // biome-ignore lint/correctness/noUnsafeFinally: 主错误已作为事件送达，收尾错误必须独立报告
        throw AppError.withFields('UNAVAILABLE', '运行收尾失败，必须检查持久状态和操作回执', {
          errors: [...failures],
        })
      }
    }
  }

  private async frame(
    signal: AbortSignal,
    decoder: ActTurnDecoder,
    repair: { provider: boolean; recovery: boolean } = { provider: false, recovery: false },
    attempt = 0
  ): Promise<Nullable<ActComposedFrame>> {
    const { model, limits, frames, view } = this.options
    const protocolInstructions = decoder.instructions
    const maintenanceSignal = AbortSignal.any([
      signal,
      ...(this.options.control ? [this.options.control.turnSignal()] : []),
    ])
    const { outputTokens, window, budget } = this.capacity()
    const retainedFrameLimit = Math.floor(window * this.policy.retainedFrameRatio)
    let rebuiltFromTokens: Optional<number>
    let rebuild: ActComposedFrame['retention']['rebuild']
    let needsMaintenance = false
    const recovery = this.prefix.recovery!
    // 显式整理请求在请求边界处理：Runtime 先封段，再运行整理支线
    if (attempt === 0)
      await frames.maintain?.({ reason: 'boundary', targetChars: budget }, maintenanceSignal)
    const evidence = await view.build(
      { maxChars: limits.projectionChars, visibleExecutionIds: await frames.visibleExecutions() },
      signal
    )
    const reminder = this.respondingToGuidance
      ? 'frame.feedback.steering'
      : this.silentTurns > 0 && this.silentTurns % AgentTuning.silentTurnsPerUpdate === 0
        ? 'frame.feedback.progress'
        : undefined
    const completionStatus = this.completionFeedback
      ? {
          completed: this.completionFeedback.completed,
          reason: this.completionFeedback.reason,
          recovery: this.completionFeedback.recovery,
        }
      : undefined
    const completionRecovery = completionStatus
      ? prompt(
          this.options.promptLanguage,
          'frame.feedback.completion',
          JSON.stringify(completionStatus)
        )
      : ''
    // 本次运行里连续没有进展的步数：从运行开始时的计数起算，用户新的输入之后重新给机会
    const repeated = evidence.progress.repeatedSteps
    if (isUndefined(this.stallBase) || repeated < this.stallBase) this.stallBase = repeated
    const repeatedSteps = repeated - this.stallBase
    const reflection =
      repeatedSteps >= ContextPlanTuning.stallReflect
        ? prompt(this.options.promptLanguage, 'frame.feedback.stall', repeatedSteps)
        : ''
    // 同一会话每帧同一个缓存键：认它的供应商把这个会话的请求路由到同一处前缀缓存
    const cacheKey = await sessionCacheKey(this.options.sessionId)
    // 本次组帧只在第一次投影时决定是否沿用上次出线；放弃后同一次组帧里的重组不再沿用
    let retain = this.policy.retainedFrameRatio > 0
    // 去掉插入帧，保留相同逻辑事件、当前正文、协议和不透明续接；两份同口径估算之差是历史帧开销。
    // 只在本地编译，不发送、不消费租约；固定开销不会被误算成重复状态。
    const historyTokens = async (
      compiled: CompiledModelRequest,
      logical: readonly ModelHistoryMessage[],
      images: readonly ActImage[]
    ) => {
      signal.throwIfAborted()
      const plain = await this.compiler.compileModelTurn(
        { ...compiled.request, history: logical, images },
        model,
        limits.safetyTokens,
        this.planner.calibration()
      )
      signal.throwIfAborted()
      return Math.max(0, compiled.estimate.tokens - plain.estimate.tokens)
    }
    let cycle: Awaited<ReturnType<typeof frames.beginFrame>> | undefined
    let maxImages: number | undefined
    const assemble = async (maxChars: number) => {
      cycle ??= await frames.beginFrame(evidence, signal, budget)
      if (!cycle.retainFrames) retain = false
      const projected = await cycle.project(maxChars, maxImages)
      const phase = frames.phase?.() ?? { phase: 'work' as const, instructions: '', promptIds: [] }
      const logical = projected.history ?? []
      const protocol = `${protocolInstructions}\n${phase.instructions}${completionRecovery}${reflection}\n${prompt(
        this.options.promptLanguage,
        'frame.output.limit',
        outputTokens
      )}`
      const state = projected.appendState
      const scope =
        state?.scope &&
        frames.fold &&
        (decoder.response?.type === 'tools' || decoder.appendScope) &&
        phase.phase === 'work' &&
        !reflection &&
        !completionRecovery
          ? await sha256Hex(
              JSON.stringify([
                model.id,
                this.options.instructions,
                decoder.response,
                this.options.promptLanguage,
                frames.mode,
                decoder.appendScope ?? protocolInstructions,
                phase.instructions,
                outputTokens,
                projected.segment?.id,
                projected.segment?.revision,
                state.scope,
              ])
            )
          : undefined
      const retained = retain
        ? this.retained(logical, projected.images, scope, state?.observationScope)
        : undefined
      const continued = Boolean(retained?.journal?.complete && !state?.transient)
      const history = retained ? retained.history : projected.history
      const reconciled = await cycle.reconcile(
        projected.body,
        history ?? [],
        retained?.body,
        signal,
        continued
      )
      const body = reconciled.body
      const base = framedRequest(
        {
          history,
          instructions: this.options.instructions,
          images: retained?.images ?? projected.images,
          compiledPrompt: reconciled.prompt,
          dynamic: reconciled.dynamic,
          materials: [
            {
              ref: evidence.id,
              origin: 'runtime-view',
              text: body,
              totalChars: body.length,
            },
          ],
          response: decoder.response ?? { type: 'text' },
          mode: phase.phase === 'maintenance' ? 'maintenance' : 'work',
          outputTokens,
          cacheKey,
        },
        protocol,
        this.options.promptLanguage,
        continued && decoder.response?.type === 'tools'
      )
      // 原生增量帧可省略固定协议，单轮提醒仍须进入实际请求及预算。
      const request = reminder
        ? {
            ...base,
            protocol: (base.protocol ?? '') + prompt(this.options.promptLanguage, reminder),
          }
        : base
      const compiled = await this.compiler.compileModelTurn(
        request,
        model,
        limits.safetyTokens,
        this.planner.calibration()
      )
      const layout = modelRequestEncoder.layout(compiled.request)
      return {
        publication: cycle,
        observed: state?.observed,
        journal:
          scope && state
            ? {
                scope,
                continued,
                inherited: retained?.journal?.observationScope,
                observationScope: state.observed
                  ? state.observationScope
                  : retained?.journal?.observationScope,
                append:
                  !reminder &&
                  !state.transient &&
                  (!state.observed || Boolean(state.observationScope)) &&
                  !reconciled.dynamic?.exchanges?.length &&
                  Boolean(reconciled.dynamic),
              }
            : undefined,
        segment: projected.segment,
        phase,
        request,
        maxChars,
        compiled,
        logical,
        body,
        images: projected.images,
        positions: (retained?.positions ?? logical.map((_, index) => index)).map(
          (index) => layout.historyPositions[index]!
        ),
        retained: Boolean(retained),
        historyTokens: retained ? await historyTokens(compiled, logical, projected.images) : 0,
      }
    }
    const fits = (current: Awaited<ReturnType<typeof assemble>>) =>
      current.compiled.okToSend && current.compiled.estimate.tokens <= window
    const compose = async (maxChars: number) => {
      let current = await assemble(maxChars)
      while (!fits(current) && current.images.length && maxImages !== 0) {
        if (isUndefined(maxImages) && current.images.length === 1) break
        maxImages = Math.floor(
          Math.min(current.images.length, maxImages ?? current.images.length) / 2
        )
        current = await assemble(maxChars)
      }
      return current
    }
    // 候选只在本地编译；不清除已接受前缀、不确认交付。增长按重新积累前缀的布局保守估算。
    const recoveryGrowth = () => {
      const samples = [...recovery.increases].sort((a, b) => a - b)
      return Math.max(
        this.planner.growth(window, true),
        samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.75))] ?? 0
      )
    }
    const recoverPrefix = async (
      previous: Awaited<ReturnType<typeof compose>>,
      maxChars: number,
      capacity: boolean
    ) => {
      retain = false
      const candidate = await compose(maxChars)
      if (capacity && previous.retained) {
        const growth = Math.max(
          recoveryGrowth(),
          isUndefined(recovery.tokens) ? 0 : previous.compiled.estimate.tokens - recovery.tokens
        )
        const runwayTurns = Math.max(0, (window - candidate.compiled.estimate.tokens) / growth)
        const repeated =
          !isUndefined(recovery.rebuiltAt) &&
          recovery.accepted - recovery.rebuiltAt < this.policy.minTurns
        rebuild = {
          beforeTokens: previous.compiled.estimate.tokens,
          afterTokens: candidate.compiled.estimate.tokens,
          runwayTurns,
          repeated,
        }
        needsMaintenance ||= !fits(candidate) || runwayTurns < this.policy.minTurns || repeated
      }
      return candidate
    }
    // 同一段/同一工作集无效不重试；跨提交也保留冷却，只有真正接受的业务请求推进计数。
    const maintainPressure = async (
      current: Awaited<ReturnType<typeof compose>>,
      targetChars: number
    ) => {
      const spent = recovery.maintenance
      if (
        attempt > 0 ||
        !frames.maintain ||
        current.phase.phase === 'finalizing' ||
        (spent &&
          (recovery.accepted - spent.at < this.policy.minTurns ||
            (spent.segment && spent.segment === current.segment?.id) ||
            (spent.body === current.body &&
              JSON.stringify(spent.logical) === JSON.stringify(current.logical))))
      )
        return false
      recovery.maintenance = {
        at: recovery.accepted,
        segment: current.segment?.id,
        logical: current.logical,
        body: current.body,
      }
      if (current.segment) this.planner.exhaust(current.segment.id)
      let published = false
      try {
        // 逻辑历史本身过大时先用既有封段口形成可整理卷；原始记录仍可召回。
        if (needsMaintenance) await this.fold('overflow', budget, signal)
        published = await frames.maintain({ reason: 'pressure', targetChars }, maintenanceSignal)
      } catch (error) {
        signal.throwIfAborted()
        maintenanceSignal.throwIfAborted()
        Log.tag('ActRuntime').debug('压力整理失败，重新核对可发送的机械候选', error)
      }
      // 新升级路径可能已封段，必须重读；既有超窗兜底未发布时不重复封段。
      return needsMaintenance || published
    }
    // 恢复预算是兜底。先验证最小投影，再有界试算能容纳的较大正文，避免直接截掉仍可交付的材料。
    // 试算不调用模型、不确认送达；最终重建选中的投影，所有状态仍按它核对。
    const recoverProjection = async () => {
      let lower = Math.min(budget, limits.recoveryChars)
      let upper = budget
      let best = await compose(lower)
      if (!fits(best) || repair.recovery || upper <= lower) return best
      const desired = Math.max(
        best.compiled.estimate.tokens,
        window - this.policy.minTurns * this.planner.growth(window, best.retained)
      )
      let last = lower
      for (
        let count = 0;
        count < ContextPlanTuning.projectionAttempts && upper - lower > 1;
        count++
      ) {
        signal.throwIfAborted()
        last = Math.floor((lower + upper) / 2)
        const candidate = await compose(last)
        if (fits(candidate) && candidate.compiled.estimate.tokens <= desired) {
          lower = last
          best = candidate
        } else upper = last
      }
      signal.throwIfAborted()
      return last === lower ? best : compose(lower)
    }
    // 整理支线的目标：给结构性超载留出 minTurns 轮的增长
    const target = Math.max(
      512,
      this.planner.chars(
        Math.max(1, window - this.policy.minTurns * this.planner.growth(window)),
        limits.projectionChars
      )
    )
    let folded = false
    if (repair.provider) {
      folded = await this.fold('provider', budget, signal)
      // 供应商说放不下、又没有可封的历史：交给整理支线收紧展示
      if (
        !folded &&
        attempt === 0 &&
        (await frames.maintain?.({ reason: 'provider', targetChars: target }, maintenanceSignal))
      )
        return this.frame(
          signal,
          decoder,
          { provider: false, recovery: repair.recovery },
          attempt + 1
        )
    }
    const first = repair.recovery ? Math.min(budget, limits.recoveryChars) : budget
    let current = await compose(first)
    if (attempt > 0 && recovery.maintenance) {
      recovery.maintenance = {
        ...recovery.maintenance,
        segment: current.segment?.id,
        logical: current.logical,
        body: current.body,
      }
    }
    let runway = this.planner.runway(current.compiled.estimate.tokens, window, current.retained)
    retain = current.retained
    // 历史帧达到独立预算或完整请求放不下时，先从逻辑历史和完整当前帧重建。
    // 重建重新核对正文交付，不封段、不消费租约，也不凭增长预测改写事实。
    if (current.retained && (current.historyTokens > retainedFrameLimit || !fits(current))) {
      if (current.historyTokens > retainedFrameLimit) rebuiltFromTokens = current.historyTokens
      current = await recoverPrefix(current, first, !fits(current))
      if (needsMaintenance && (await maintainPressure(current, target)))
        return this.frame(signal, decoder, repair, attempt + 1)
      runway = this.planner.runway(current.compiled.estimate.tokens, window, current.retained)
    }
    // 预测性改写前缀会打断供应商缓存：缓存命中高时只做容量水位驱动的整段封存，
    // 不做退役/重建这类零碎改写；缓存本来就冷时才允许提前退卡。
    const occupancy = () => current.compiled.estimate.tokens / window
    // 只比较同一请求的实测用量。缺报保持未知，不把未知当作冷缓存。
    const cacheHitRatio = () => {
      const cache = recovery.cache
      if (
        !cache?.samples.length ||
        cache.segment !== current.segment?.id ||
        cache.revision !== current.segment.revision
      )
        return undefined
      return (
        cache.samples.reduce((n, s) => n + s.read, 0) /
        cache.samples.reduce((n, s) => n + s.input, 0)
      )
    }
    const forecastEligible = () =>
      !current.retained && occupancy() >= ContextPlanTuning.forecastFloor
    const proactiveEligible = () => {
      if (!current.retained || occupancy() < this.policy.compactRatio) return false
      // 宿主明示水位仍优先。热前缀且增长慢，允许等到复核点或预计余量不足。
      return (
        !isUndefined(frames.policy?.compactRatio) ||
        occupancy() >= ContextPlanTuning.cacheReviewRatio ||
        runway < this.policy.minTurns ||
        (cacheHitRatio() ?? 0) < ContextPlanTuning.cacheWarmRatio
      )
    }
    if (
      !repair.provider &&
      (!fits(current) ||
        (forecastEligible() &&
          runway < this.policy.foldTurns &&
          (cacheHitRatio() ?? 1) < ContextPlanTuning.cacheWarmRatio)) &&
      (await frames.retire?.(signal))
    ) {
      retain = false
      this.prefix.transcript = undefined
      this.prefix.visualTranscript = undefined
      cycle = undefined
      current = await compose(first)
      runway = this.planner.runway(current.compiled.estimate.tokens, window, current.retained)
    }
    // 先收紧本帧可变投影；可发送的历史仍可复用，只有最小投影也放不下时才因超窗封段。
    // 封段会改写缓存前缀，不能用它代替已有的有界投影恢复。
    if (!fits(current) && current.phase.phase !== 'finalizing') {
      current = await recoverProjection()
      runway = this.planner.runway(current.compiled.estimate.tokens, window, current.retained)
    }
    // 保留前缀也参与提前封段：工作占用越过上限或剩余轮数不足时主动封段，
    // 让缓存前缀只在一处、一次改写，并把后续轮次压回可接受的长上下文区间。
    // 抖动只抑制预测性的提前封段；实际超窗仍尝试回收已可封存的历史，每次组帧最多成功封一次。
    if (
      !folded &&
      !repair.provider &&
      (!fits(current) || ((proactiveEligible() || forecastEligible()) && !this.planner.thrashing()))
    ) {
      const reason = !fits(current)
        ? ('overflow' as const)
        : proactiveEligible()
          ? ('runway' as const)
          : runway < this.policy.foldTurns
            ? ('runway' as const)
            : runway < this.policy.boundaryTurns && (await frames.boundary?.(signal))
              ? ('boundary' as const)
              : undefined
      if (reason && (await this.fold(reason, budget, signal))) {
        folded = true
        cycle = undefined
        current = await compose(budget)
        runway = this.planner.runway(current.compiled.estimate.tokens, window, current.retained)
      }
    }
    if (!fits(current) && current.phase.phase !== 'finalizing') {
      current = await recoverProjection()
      runway = this.planner.runway(current.compiled.estimate.tokens, window, current.retained)
    }
    // 除回收收益差/短期复发升级外，保留不可发送时的压力整理兜底；低预测和缺页本身不触发。
    const faults = current.segment?.faults ?? 0
    const faulting =
      faults >= ContextPlanTuning.faultCount &&
      faults * ContextPlanTuning.faultTurns >= (current.segment?.turns ?? 0)
    if (!fits(current) && current.phase.phase !== 'finalizing') {
      // 同一段只整理一次：整理过仍不够，就不再每轮重复，等下次封段
      const segment = current.segment?.id
      if (attempt > 0 && segment) this.planner.exhaust(segment)
      if (await maintainPressure(current, target))
        return this.frame(signal, decoder, repair, attempt + 1)
      if (!fits(current)) {
        current = await compose(Math.min(budget, limits.recoveryChars))
        if (!fits(current)) {
          frames.pressure?.()
          current = await compose(budget)
        }
      }
    }
    // 仍放不下只剩恢复窗口：基础目标、当前图片和必要运行状态必须装得下
    if (!fits(current)) current = await compose(Math.min(budget, limits.recoveryChars))
    if (!fits(current)) return null
    runway = this.planner.runway(current.compiled.estimate.tokens, window, current.retained)
    const tighten = prompt(this.options.promptLanguage, 'context.status.shrink')
    const overload = faulting
      ? prompt(this.options.promptLanguage, 'context.status.reload', faults, tighten)
      : (folded ||
            this.planner.thrashing() ||
            Boolean(current.segment && this.planner.exhausted(current.segment.id))) &&
          runway < this.policy.minTurns
        ? prompt(this.options.promptLanguage, 'context.status.pressure', tighten)
        : undefined
    const status = (tokens: number) => {
      const turns = this.planner.runway(tokens, window, current.retained)
      return {
        mode: frames.mode,
        phase: current.phase.phase,
        frameId: evidence.id,
        automaticHistory: optionalWhen(Boolean(frames.fold), true as const),
        pressure:
          turns < this.policy.foldTurns
            ? ('critical' as const)
            : turns < this.policy.boundaryTurns
              ? ('warning' as const)
              : ('normal' as const),
        inputTokens: tokens,
        precision: current.compiled.estimate.precision,
        basis: current.compiled.estimate.basis,
        inputLimit: window,
        outputReserve: outputTokens,
        safetyReserve: limits.safetyTokens,
        remainingTokens: Math.max(0, window - tokens),
        advice: prompt(this.options.promptLanguage, 'context.status.archive'),
        runway: {
          turns: Math.max(0, Math.floor(turns)),
          growthPerTurn: this.planner.growth(window, current.retained),
        },
        segment: current.segment
          ? {
              index: current.segment.index,
              turns: current.segment.turns,
              volumes: current.segment.volumes,
            }
          : undefined,
        cache: this.cache,
        overload: frames.managesHistory ? undefined : overload,
        stall:
          repeatedSteps >= ContextPlanTuning.stallNotice
            ? {
                repeatedSteps,
                advice: prompt(this.options.promptLanguage, 'context.status.stall'),
              }
            : undefined,
      }
    }
    const finalize = async () => {
      let compiled = current.compiled
      let tokens = compiled.estimate.tokens
      for (let count = 0; count < 3; count++) {
        compiled = await this.compiler.compileModelTurn(
          { ...current.request, contextStatus: status(tokens) },
          model,
          limits.safetyTokens,
          this.planner.calibration()
        )
        if (compiled.estimate.tokens === tokens) break
        tokens = compiled.estimate.tokens
      }
      return compiled
    }
    let compiled = await finalize()
    let retainedTokens = current.retained
      ? await historyTokens(compiled, current.logical, current.images)
      : 0
    // 状态说明也是实际请求的一部分；追加后越界仍先收紧投影，再判断容量受阻。
    if (
      !compiled.okToSend ||
      compiled.estimate.tokens > window ||
      retainedTokens > retainedFrameLimit
    ) {
      if (retainedTokens > retainedFrameLimit) rebuiltFromTokens = retainedTokens
      current = await recoverPrefix(
        { ...current, compiled },
        compiled.okToSend && compiled.estimate.tokens <= window
          ? first
          : Math.min(budget, limits.recoveryChars),
        !compiled.okToSend || compiled.estimate.tokens > window
      )
      if (needsMaintenance && (await maintainPressure(current, target)))
        return this.frame(signal, decoder, repair, attempt + 1)
      compiled = await finalize()
      retainedTokens = 0
    }
    // recoveryChars 是初始恢复投影，不是正文的硬下限。固定状态说明可能刚好把它推过窗口；
    // 有界缩小可选正文后重新编译完整请求，仍保留投影器的必要事实，不提前进入最后交付轮。
    for (
      let attempt = 0;
      (!compiled.okToSend || compiled.estimate.tokens > window) &&
      attempt < ContextPlanTuning.projectionAttempts &&
      current.maxChars > 1;
      attempt++
    ) {
      current = await compose(
        Math.max(1, Math.floor(current.maxChars * ContextPlanTuning.finalProjectionRatio))
      )
      compiled = await finalize()
    }
    if (!compiled.okToSend || compiled.estimate.tokens > window) return null
    // 只从选中的完整请求学习字符密度，本地探测不挤占后续帧的样本。
    this.planner.density(requestChars(compiled.request), compiled.estimate.tokens)
    frames.setPhase(current.phase.phase)
    if (!(await view.validate(evidence, signal)))
      throw new AppError('STALE_VIEW', '发送前证据版本发生变化')
    signal.throwIfAborted()
    const frameRef = await current.publication.publish(current.body, signal)
    signal.throwIfAborted()
    return {
      frameRef: frameRef || undefined,
      promptIds: [
        ...(current.journal?.continued && compiled.request.response.type === 'tools'
          ? []
          : [
              compiled.request.response.type === 'tools'
                ? 'frame.heading.tools'
                : 'frame.heading.text',
            ]),
        'frame.output.limit',
        'context.status',
        ...(current.phase.promptIds ?? []),
        ...(completionRecovery ? ['frame.feedback.completion'] : []),
        ...(reflection ? ['frame.feedback.stall'] : []),
        ...(reminder ? [reminder] : []),
      ],
      projection: {
        revision: evidence.scope.revision,
        cursor: 0,
        records: [],
        chars: current.request.materials[0]!.text.length,
      },
      segment: current.segment,
      repeatedSteps,
      observed: current.observed,
      logical: current.logical,
      body: current.body,
      images: current.images,
      positions: current.positions,
      retained: current.retained,
      retainFrames: current.publication.retainFrames,
      journal: current.journal,
      retention: {
        limitTokens: retainedFrameLimit,
        historyTokens: retainedTokens,
        rebuiltFromTokens,
        rebuild: rebuild ? { ...rebuild, afterTokens: compiled.estimate.tokens } : undefined,
      },
      ...compiled,
    }
  }

  /**
   * 新投影以上次接受请求的逻辑历史开头时，沿用那次完整的稳定消息前缀，再追加新条目；
   * 历史被改写（封段、超窗重组等）就返回 undefined，本帧完整重发并重新开始保留。
   * 断点跟随逻辑条目的实际位置，另保留上次请求末尾；相同内容和插入帧不共享标记。
   */
  private retained(
    logical: readonly ModelHistoryMessage[],
    images: readonly ActImage[],
    scope: Optional<string>,
    observationScope: Optional<string>
  ): Optional<{
    journal?: ActRequestTranscript['journal']
    history: readonly ModelHistoryMessage[]
    body: string
    images: readonly ActImage[]
    positions: readonly number[]
  }> {
    const identity = ({ cacheBreakpoint: _mark, ...message }: ModelHistoryMessage) =>
      JSON.stringify(message)
    const transcript = [this.prefix.visualTranscript, this.prefix.transcript].find(
      (candidate) =>
        candidate &&
        (!candidate.journal ||
          (candidate.journal.scope === scope &&
            (!candidate.journal.observationScope ||
              candidate.journal.observationScope === observationScope))) &&
        logical.length >= candidate.logical.length &&
        candidate.logical.every(
          (message, index) => identity(message) === identity(logical[index]!)
        ) &&
        !isUndefined(remainingFrameImages(images, candidate.images))
    )
    if (!transcript) return undefined
    // 帧里也有首次交付的事实正文；容量与历史帧预算在完整组帧后核对，重建会重新交付必要正文。
    // 逻辑条目在已发送前缀中的位置不会变；不能按内容匹配，否则重复结果会串标。
    const marked = new Set(
      transcript.positions.filter((_, index) => logical[index]?.cacheBreakpoint)
    )
    const last = transcript.sent.length - 1
    const sent = transcript.sent.map(({ cacheBreakpoint: _mark, ...message }, index) =>
      index === last || marked.has(index) ? { ...message, cacheBreakpoint: true } : message
    )
    return {
      journal: transcript.journal,
      history: [...sent, ...logical.slice(transcript.logical.length)],
      body: transcript.body,
      images: remainingFrameImages(images, transcript.images)!,
      positions: [
        ...transcript.positions,
        ...logical.slice(transcript.logical.length).map((_, index) => sent.length + index),
      ],
    }
  }

  /** 本帧的输出预留、工作窗口与投影字符预算。 */
  private capacity() {
    const { model, limits } = this.options
    const outputTokens = Math.min(limits.outputTokens, model.limits.outputTokens)
    const window = Math.min(
      model.limits.inputTokens,
      model.limits.contextTokens - outputTokens - limits.safetyTokens,
      this.policy.windowTokens
    )
    return { outputTokens, window, budget: this.planner.chars(window, limits.projectionChars) }
  }

  /** 让 Runtime 封段；因容量封段时记进规划器，用来判断抖动。 */
  private async fold(
    reason: 'runway' | 'boundary' | 'overflow' | 'provider' | 'renew',
    maxChars: number,
    signal: AbortSignal
  ): Promise<boolean> {
    const folded = !!(await this.options.frames.fold?.(reason, maxChars, signal))
    if (folded) this.planner.folded()
    return folded
  }
}

/** 核心循环只依赖上下文、模型与统一执行口。 */
