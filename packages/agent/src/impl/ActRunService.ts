import { ContextLimits, createContextReference } from '@velaros-ai/context'
import { isEmpty, isNull, isString, Log, sha256Hex, waitWithSignal } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import type { ModelTurnRequest } from '@velaros-ai/kernel'

import type { ActRunServiceOptions } from '../contract/requires.js'
import type {
  ActAnswer,
  ActEvent,
  ActInput,
  ActInteraction,
  ActRunEvent,
  ActRunSnapshot,
} from '../types/act.js'
import type {
  ActPendingInteraction,
  ActRequestPrefix,
  ActRequestTranscript,
} from '../types/runtime.js'
import { prompt } from '../utils/prompts.generated.js'
import { AgentTuning } from '../utils/tuning.js'

import type { ActLoopApi } from './ActLoop.js'
import { ActLoop } from './ActLoop.js'
import { userImageUploads } from './UserImageUploads.js'

/** 持久运行管理，宿主不再自行维护平行状态机。 */
export interface ActRunServiceApi {
  /** 领运行权并推进输入；input 表示持久接纳，input-applied 绑定实际请求，input-retained 表示结束时仍未消费。消费方关闭迭代时收束执行。 */
  submit(input: string | ActInput, signal?: AbortSignal): AsyncIterable<ActRunEvent>
  /** 标记主线压缩区间。结束回调只作用于本次运行，参数表示是否写入新上下文。 */
  beginCompaction(): (applied: boolean) => void
  /** 以活动运行的容量策略验收候选上下文，不推进回合或调用模型。 */
  validateContext(request: ModelTurnRequest, signal: AbortSignal): Promise<void>
  /** 归档并在下一轮递交运行中补充，保留当前模型响应与工具派发。 */
  steer(input: string | ActInput): Promise<void>
  /** 创建可由宿主回答的交互，取消会拒绝等待。 */
  request(
    kind: ActInteraction['kind'],
    message: string,
    signal: AbortSignal,
    detail?: unknown
  ): Promise<unknown>
  /** 只回答当前运行的一次交互，重复或陈旧回答拒绝。 */
  answer(answer: ActAnswer): Promise<void>
  /** 获取当前或重启恢复的运行状态。 */
  inspect(): Promise<ActRunSnapshot>
  /** 按持久序号分页读取事件。 */
  events(after?: number, limit?: number): Promise<readonly ActEvent[]>
  /** 取消当前运行及其交互。 */
  cancel(): void
  /** 取消并等待所有运行收束。 */
  close(): Promise<void>
}

/** 同一会话的运行、输入和交互使用现有上下文存储记录真实生命周期。 */
class ActRunService implements ActRunServiceApi {
  private loop?: ActLoopApi
  private openedPrefix = false
  private readonly prefix: ActRequestPrefix = {}
  private active?: Promise<void>
  private controller?: AbortController
  private turnController = new AbortController()
  private runId = ''
  private status: ActRunSnapshot['status'] = 'idle'
  private closed = false
  private readonly pending = new Map<string, ActPendingInteraction>()
  private readonly inputs: Array<Extract<ActRunEvent, { type: 'input' }>> = []
  private prepared: Array<Extract<ActRunEvent, { type: 'input' }>> = []
  private readonly unapplied = new Map<string, Extract<ActRunEvent, { type: 'input' }>>()
  private readonly outbox: ActRunEvent[] = []
  private readonly wake = new Set<() => void>()
  private writes: Promise<void> = Promise.resolve()
  private inputWrites: Promise<void> = Promise.resolve()
  private steering = 0
  public constructor(private readonly options: ActRunServiceOptions) {}

  public beginCompaction(): (applied: boolean) => void {
    const runId = this.runId
    let finished = false
    const publish = (phase: 'started' | 'applied' | 'skipped') => {
      if (finished || !this.active || this.runId !== runId || this.controller?.signal.aborted)
        return
      this.outbox.push({ type: 'context-compaction', runId, phase, timestamp: Date.now() })
      this.notify()
    }
    publish('started')
    return (applied) => {
      publish(applied ? 'applied' : 'skipped')
      finished = true
    }
  }

  public async validateContext(request: ModelTurnRequest, signal: AbortSignal): Promise<void> {
    if (!this.loop || !this.active || this.closed)
      throw new AppError('UNAVAILABLE', '上下文验收需要活动运行')
    await this.loop.validateContext(request, signal)
  }

  public async *submit(input: string | ActInput, signal?: AbortSignal): AsyncIterable<ActRunEvent> {
    if (this.closed || this.active) throw new AppError('CLOSED', '会话已关闭或已有活动运行')
    this.inputs.length = 0
    this.prepared = []
    this.unapplied.clear()
    this.runId = crypto.randomUUID()
    this.status = 'idle'
    this.controller = new AbortController()
    this.turnController = new AbortController()
    const combined = AbortSignal.any([this.controller.signal, ...(signal ? [signal] : [])])
    let restored = false
    this.loop = new ActLoop(
      {
        ...this.options,
        control: {
          runId: this.runId,
          pending: () => !isEmpty(this.inputs) || this.steering > 0,
          turnSignal: () => this.turnController.signal,
          beforeTurn: async (turnSignal) => {
            await this.inputWrites
            turnSignal.throwIfAborted()
            if (!restored) {
              const state = await this.options.storage.selectSnapshot(this.options.sessionId, [
                { kind: 'user' },
                { title: 'model-request', latest: true },
                { title: 'act:event' },
              ])
              const startedSequence = state?.metadata.task?.startedSequence ?? 0
              // 按原始受理记录归属核对任务边界，旧事件的未消费身份不能进入显式新任务。
              const taskInputs = new Set(
                state?.records
                  .filter(
                    (record) =>
                      record.kind === 'user' &&
                      record.ref.sessionId === this.options.sessionId &&
                      record.sequence > startedSequence
                  )
                  .map((record) => record.ref.id)
              )
              // 只查看同一任务最近的请求；不越过失败、超窗或换模去捡旧样本。
              const latest = state?.records.find((record) => record.title === 'model-request')
              let usage: Optional<Extract<ActRunEvent, { type: 'usage' }>>
              let accepted = false
              const applied = new Set<string>()
              const inputs: Array<Extract<ActRunEvent, { type: 'input' }>> = []
              for (const record of state?.records ?? [])
                if (record.title === 'act:event') {
                  const event = JSON.parse(
                    (await this.options.storage.get(this.options.sessionId, record.objectId))!
                  ) as ActRunEvent
                  if (latest && record.sequence > latest.sequence) {
                    if (
                      event.type === 'usage' &&
                      event.requestId === `${event.runId}:${latest.ref.id}`
                    )
                      usage = event
                    if (event.type === 'accepted' && event.turnId === latest.ref.id) accepted = true
                  }
                  if (event.type === 'input-applied') applied.add(event.ref.id)
                  if (event.type === 'input' && taskInputs.has(event.ref.id)) inputs.push(event)
                }
              if (!this.openedPrefix) {
                this.openedPrefix = true
                if (latest && accepted) await this.restoreRequestPrefix(latest.ref.id)
              }
              if (latest && latest.sequence > startedSequence && accepted && usage) {
                const body = await this.options.storage.get(this.options.sessionId, latest.objectId)
                if (body) {
                  const prior = JSON.parse(body) as {
                    runId: string
                    textBytes?: number
                    requestAudit?: { model: string; modelTruncated: boolean }
                  }
                  if (
                    prior.runId === usage.runId &&
                    prior.requestAudit?.model === this.options.model.id &&
                    !prior.requestAudit.modelTruncated &&
                    prior.textBytes &&
                    Number.isSafeInteger(prior.textBytes) &&
                    prior.textBytes > 0 &&
                    Number.isSafeInteger(usage.inputTokens) &&
                    usage.inputTokens > 0
                  )
                    run.restoreMeasurement(prior.textBytes, usage.inputTokens)
                }
              }
              for (const event of inputs)
                if (
                  event.ref.sessionId === this.options.sessionId &&
                  !(event.source === 'submit' && event.runId === this.runId) &&
                  !applied.has(event.ref.id) &&
                  !this.inputs.some((item) => item.ref.id === event.ref.id)
                ) {
                  this.inputs.push(event)
                  this.unapplied.set(event.ref.id, event)
                }
              restored = true
            }
            this.turnController = new AbortController()
            this.prepared = [...this.inputs]
            for (const { ref } of this.prepared)
              if (
                !(await this.options.view.inspect())?.goals.some(
                  (goal) => goal.id === ref.id && goal.sessionId === ref.sessionId
                )
              )
                await this.options.view.appendGoal(ref, turnSignal)
          },
          applied: async (turnId, turnSignal) => {
            turnSignal.throwIfAborted()
            for (const input of this.prepared) {
              await this.emit({
                type: 'input-applied',
                runId: this.runId,
                ref: input.ref,
                inputId: input.inputId,
                turnId,
              })
              const index = this.inputs.findIndex((item) => item.ref.id === input.ref.id)
              if (index >= 0) this.inputs.splice(index, 1)
            }
            this.prepared = []
          },
        },
      },
      this.prefix
    )
    const run = this.loop
    let finished = false
    this.active = (async () => {
      try {
        let terminal: Optional<ActRunEvent>
        for await (const event of run.submit(input, combined)) {
          if (
            event.type === 'state' &&
            ['completed', 'cancelled', 'failed', 'context_blocked'].includes(event.status)
          ) {
            this.status = event.status
            terminal = event
          } else await this.emit(event)
        }
        // 只有执行、租约和帧收尾全部完成后，才向消费者提交终态。
        await this.retainInputs()
        await this.saveRequestPrefix()
        if (terminal) await this.emit(terminal)
      } catch (error) {
        this.status = 'failed'
        try {
          await this.retainInputs()
          await this.emit({ type: 'error', runId: this.runId, message: String(error) })
          await this.emit({ type: 'state', runId: this.runId, status: 'failed' })
        } catch {
          Log.tag('ActRuntime').debug(
            'ActRunService 已进入异常处理或降级分支'
          ) /* 存储故障不能掩盖最初的失败；仍由消费方收到异常。 */
        }
        throw error
      } finally {
        await this.inputWrites
        for (const item of this.pending.values())
          item.reject(new AppError('CLOSED', '运行已经结束'))
        this.pending.clear()
        finished = true
        this.notify()
      }
    })()
    // 消费方以外的事件（交互、运行中输入）也能唤醒同一个流。
    void this.active.catch(() => {
      finished = true
      this.notify()
    })
    try {
      while (!finished || !isEmpty(this.outbox)) {
        if (!isEmpty(this.outbox)) {
          yield this.outbox.shift()!
          continue
        }
        await new Promise<void>((resolve) => this.wake.add(resolve))
      }
      await this.active
    } finally {
      this.cancel()
      await this.active.catch(() => {
        Log.tag('ActRuntime').debug('ActRunService 已进入异常处理或降级分支')
      })
      this.active = undefined
      this.loop = undefined
      this.controller = undefined
      this.outbox.length = 0
    }
  }
  public async steer(input: string | ActInput): Promise<void> {
    if (
      !this.active ||
      !this.controller ||
      this.controller.signal.aborted ||
      ['completed', 'cancelled', 'failed', 'context_blocked'].includes(this.status)
    )
      throw new AppError('UNAVAILABLE', '没有可接收引导的活动运行')
    const signal = this.controller.signal
    const value = isString(input) ? { text: input } : input
    if (!value.text && !value.files?.length && !value.images?.length)
      throw new AppError('VALIDATION', '输入不能为空')
    const images = value.images ?? []
    userImageUploads.validate(images)
    this.steering++
    this.turnController.abort(new AppError('CANCELLED', '新的用户输入已到达'))
    const write = this.inputWrites.then(async () => {
      signal.throwIfAborted()
      const record = await this.options.context.ingest(
        {
          text: value.text ?? prompt(this.options.promptLanguage, 'input.images.placeholder'),
          files: value.files,
        },
        signal
      )
      await userImageUploads.archive(this.options.context, record.ref, images, signal)
      // 输入在持久化接受之前使旧验收失效；与完成 CAS 竞争失败时明确拒绝本次引导。
      if (this.status !== 'idle') await this.options.view.appendGoal(record.ref, signal)
      const text = await this.options.storage.get(record.ref.sessionId, record.objectId)
      if (isNull(text)) throw new AppError('NOT_FOUND', '已接受的引导原文不存在')
      const receipt: Extract<ActRunEvent, { type: 'input' }> = {
        type: 'input',
        runId: this.runId,
        ref: record.ref,
        inputId: value.inputId,
        source: 'steer',
        text,
        origin: value.origin,
      }
      await this.emit(receipt)
      this.inputs.push(receipt)
    })
    this.inputWrites = write
      .catch((error) => this.controller?.abort(error))
      .finally(() => {
        this.steering--
      })
    await write
  }
  public async request(
    kind: ActInteraction['kind'],
    message: string,
    signal: AbortSignal,
    detail?: unknown
  ): Promise<unknown> {
    const controller = this.controller
    const runId = this.runId
    if (!this.active || !controller || controller.signal.aborted)
      throw new AppError('UNAVAILABLE', '交互需要活动运行')
    const requestSignal = AbortSignal.any([signal, controller.signal])
    requestSignal.throwIfAborted()
    const ref = await waitWithSignal(
      createContextReference(this.options.storage, this.options.sessionId),
      requestSignal
    )
    requestSignal.throwIfAborted()
    if (
      this.closed ||
      !this.active ||
      this.controller !== controller ||
      this.runId !== runId ||
      ['completed', 'cancelled', 'failed', 'context_blocked'].includes(this.status)
    )
      throw new AppError('UNAVAILABLE', '交互所属运行已经结束')
    const request: ActInteraction = {
      id: ref.id,
      runId,
      kind,
      message,
      detail,
    }
    let resolve!: (value: unknown) => void
    let reject!: (reason: unknown) => void
    const value = new Promise<unknown>((yes, no) => {
      resolve = yes
      reject = no
    })
    this.pending.set(request.id, { request, resolve, reject })
    const waiting = waitWithSignal(value, requestSignal)
    void waiting.catch(() => {
      Log.tag('ActRuntime').debug('ActRunService 已进入异常处理或降级分支')
    })
    try {
      // 交互身份由本运行持有；detail 仍是不透明宿主值，不新增深复制要求。
      await this.emit({ type: 'interaction', runId, request: { ...request } })
      return await waiting
    } finally {
      this.pending.delete(request.id)
      await this.saveState()
    }
  }
  public async answer(answer: ActAnswer): Promise<void> {
    const item = this.pending.get(answer.id)
    if (
      !item ||
      answer.runId !== this.runId ||
      item.request.runId !== answer.runId ||
      this.controller?.signal.aborted
    )
      throw new AppError('CONFLICT', '交互回答已过期或不属于当前运行')
    this.pending.delete(answer.id)
    try {
      await this.emit({ type: 'answer', runId: this.runId, id: answer.id })
      item.resolve(answer.value)
    } catch (error) {
      item.reject(error)
      throw error
    }
  }
  public async inspect(): Promise<ActRunSnapshot> {
    if (this.active) return this.snapshot()
    const snapshot = await this.options.storage.selectSnapshot(this.options.sessionId, [
      { title: 'act:state', latest: true },
    ])
    const record = snapshot?.records[0]
    if (!record) return this.snapshot()
    const value = JSON.parse(
      (await this.options.storage.get(this.options.sessionId, record.objectId))!
    ) as ActRunSnapshot
    if (['thinking', 'executing'].includes(value.status) || !isEmpty(value.pending))
      return { ...value, status: 'interrupted', pending: [] }
    return value
  }
  public async events(after = 0, limit = AgentTuning.eventPage): Promise<readonly ActEvent[]> {
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1000
    )
      throw new AppError('VALIDATION', '事件分页范围无效')
    // 常用页由索引限制读取条数；较大的页仍属于同一快照，保持宿主原有的分页范围。
    const snapshot = await this.options.storage.selectSnapshot(this.options.sessionId, [
      { title: 'act:event', after, ...(limit <= ContextLimits.recordPage ? { first: limit } : {}) },
    ])
    const records = snapshot?.records.slice(0, limit) ?? []
    return Promise.all(
      records.map(async (record) => {
        const event = JSON.parse(
          (await this.options.storage.get(this.options.sessionId, record.objectId))!
        ) as ActRunEvent
        return {
          sequence: record.sequence,
          sessionId: this.options.sessionId,
          runId: event.runId,
          event,
        }
      })
    )
  }
  public cancel(): void {
    this.controller?.abort()
    this.loop?.cancel()
    for (const item of this.pending.values()) item.reject(new AppError('CANCELLED', '运行已取消'))
    this.notify()
  }
  public async close(): Promise<void> {
    this.closed = true
    this.cancel()
    await this.active?.catch(() => {
      Log.tag('ActRuntime').debug('ActRunService 已进入异常处理或降级分支')
    })
    this.prefix.transcript = undefined
    this.prefix.visualTranscript = undefined
    this.prefix.recovery = undefined
    await this.writes
  }
  private async saveRequestPrefix(): Promise<void> {
    const cache = this.options.storage.requestPrefix
    const entry = this.prefix.transcript
    if (!cache || !entry?.journal?.complete || entry.images.length) return
    try {
      const body = JSON.stringify(entry)
      if (body.length > ContextLimits.objectChars) return
      await cache.write(
        this.options.sessionId,
        entry.requestId,
        `${await sha256Hex(body)}\n${body}`
      )
    } catch (error) {
      Log.tag('ActRuntime').warn('未能保存已接纳的请求前缀', { error })
    }
  }

  private async restoreRequestPrefix(requestId: string): Promise<void> {
    try {
      const saved = await this.options.storage.requestPrefix?.read(
        this.options.sessionId,
        requestId
      )
      if (!saved) return
      const split = saved.indexOf('\n')
      const body = saved.slice(split + 1)
      if (split < 0 || (await sha256Hex(body)) !== saved.slice(0, split)) return
      const entry: ActRequestTranscript = JSON.parse(body)
      if (entry.requestId === requestId && entry.journal?.complete && !entry.images.length)
        this.prefix.transcript = entry
    } catch (error) {
      Log.tag('ActRuntime').warn('请求前缀无法恢复，重新组帧', { error })
    }
  }

  private snapshot(): ActRunSnapshot {
    return {
      id: this.runId,
      sessionId: this.options.sessionId,
      status: this.status,
      pending: [...this.pending.values()].map((item) => ({ ...item.request })),
    }
  }
  private async saveState(): Promise<void> {
    await this.options.context.append({
      kind: 'audit',
      title: 'act:state',
      body: JSON.stringify(this.snapshot()),
    })
  }
  /** 结束前等待输入落盘，并逐条交出仍可恢复的输入身份。 */
  private async retainInputs(): Promise<void> {
    await this.inputWrites
    for (const input of this.unapplied.values())
      await this.emit({
        type: 'input-retained',
        runId: this.runId,
        ref: input.ref,
        inputId: input.inputId,
      })
  }
  private async emit(event: ActRunEvent): Promise<void> {
    if (event.type === 'text' || event.type === 'reasoning' || event.type === 'program') {
      this.outbox.push(event)
      this.notify()
      return
    }
    const write = this.writes.then(async () => {
      if (event.type === 'state') this.status = event.status
      if (event.type === 'interaction') this.status = 'waiting'
      if (event.type === 'answer') this.status = 'executing'
      await this.options.context.append({
        kind: 'audit',
        title: 'act:event',
        body: JSON.stringify(event),
      })
      if (event.type === 'input') this.unapplied.set(event.ref.id, event)
      if (event.type === 'input-applied') this.unapplied.delete(event.ref.id)
      await this.saveState()
      this.outbox.push(event)
      this.notify()
    })
    this.writes = write.catch(() => {
      Log.tag('ActRuntime').debug('ActRunService 已进入异常处理或降级分支')
    })
    await write
  }
  private notify(): void {
    for (const wake of this.wake) wake()
    this.wake.clear()
  }
}
/** 装配唯一 Act 运行服务，底层循环及上下文由同一组端口兑现。 */
export function createActRunService(options: ActRunServiceOptions): ActRunServiceApi {
  return new ActRunService(options)
}
