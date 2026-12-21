import { createContextReference, createContextRuntime } from '@velaros-ai/context'
import { isEmpty, isString, isUndefined, Log, waitWithSignal } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'

import type { AgentSupervisorOptions } from '../contract/requires.js'
import type { ActInput, ActRunEvent } from '../types/act.js'
import type { AgentJob, AgentResume, AgentStart } from '../types/delegation.js'
import type { ActiveAgentJob } from '../types/runtime.js'
import {
  agentCollaboration,
  assertAgentCollaborationAvailable,
  appendChildEvent,
  guidanceUnavailable,
} from '../utils/delegation.js'

/** 并发子运行的唯一调度面，父身份必须由宿主提供。 */
export interface AgentSupervisorApi {
  /** 父运行是否仍有活动子任务。 */
  pending(parent: string): boolean
  /** 等待新的子任务交互或收束，不调用模型轮询；includeFuture 同时等待随后创建的子任务。 */
  waitAny(parent: string, signal: AbortSignal, includeFuture?: boolean): Promise<void>
  /** 派发并立即返回句柄，输入及状态先持久化。 */
  start(parent: string, input: AgentStart, signal: AbortSignal): Promise<AgentJob>
  /** 续跑同一会话，沿用材料、授权配置和已计费预算。 */
  resume(parent: string, id: string, input: AgentResume, signal: AbortSignal): Promise<AgentJob>
  /** 读取子任务状态，重启后未完成的运行标为中断。 */
  status(parent: string, id: string): Promise<AgentJob>
  /** 等待子任务提问或真实终态；等待者取消只退出等待。 */
  wait(parent: string, id: string, signal: AbortSignal): Promise<AgentJob>
  /** 回答当前子运行的指定请求；陈旧、重复、跨父任务回答拒绝。 */
  reply(parent: string, id: string, requestId: string, value: unknown): Promise<void>
  /** 向活动子运行发送新输入；启动期间等待运行接纳，可取消本次等待。 */
  send(parent: string, id: string, input: ActInput | string, signal?: AbortSignal): Promise<void>
  /** 取消指定子运行并等待收束。 */
  cancel(parent: string, id: string): Promise<AgentJob>
  /** 父运行取消或结束时收束其全部子运行。 */
  cancelParent(parent: string): Promise<void>
  /** 停机时收束全部运行。 */
  close(): Promise<void>
}

/** 同一工厂和存储上的子运行调度；资源冲突在实际启动之前拒绝。 */
class AgentSupervisor implements AgentSupervisorApi {
  private readonly active = new Map<string, ActiveAgentJob>()
  private readonly failures = new Map<string, { parent: string; errors: readonly unknown[] }>()
  private readonly revisions = new Map<string, number>()
  private readonly seen = new Map<string, number>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private gate: Promise<unknown> = Promise.resolve()
  private closed = false
  public constructor(private readonly options: AgentSupervisorOptions) {
    for (const v of [options.concurrency, options.maxChildren])
      if (!Number.isSafeInteger(v) || v < 1)
        throw new AppError('VALIDATION', '子任务配额必须为正整数')
  }
  public pending(parent: string): boolean {
    return (
      [...this.active.values()].some((x) => x.job.parentSessionId === parent) ||
      [...this.failures.values()].some((x) => x.parent === parent)
    )
  }
  public async waitAny(parent: string, signal: AbortSignal, includeFuture = false): Promise<void> {
    signal.throwIfAborted()
    const failure = [...this.failures].find(([, x]) => x.parent === parent)
    if (failure) this.assertNoFailure(failure[0])
    const seen = this.seen.get(parent) ?? 0
    // 回答落盘只解锁 reply。只有新问题、失败或子运行收束才需要父模型再次判断。
    while ((this.revisions.get(parent) ?? 0) === seen && (includeFuture || this.pending(parent)))
      await this.waitChange(parent, seen, signal)
    this.seen.set(parent, this.revisions.get(parent) ?? 0)
    const next = [...this.failures].find(([, x]) => x.parent === parent)
    if (next) this.assertNoFailure(next[0])
  }
  public async start(parent: string, input: AgentStart, signal: AbortSignal): Promise<AgentJob> {
    return this.lock(async () => {
      signal.throwIfAborted()
      const profile = input.profile?.trim()
      if (!input.task?.trim() || !profile)
        throw new AppError('VALIDATION', '子任务需要目标与宿主配置')
      const snapshot = await this.options.storage.selectSnapshot(parent, [
        { titlePrefix: 'act:child:', latestPerTitle: true },
      ])
      const task = snapshot?.metadata.task
      const startedSequence = task?.startedSequence ?? 0
      const count =
        snapshot?.records.filter((record) => record.sequence > startedSequence).length ?? 0
      if (count >= this.options.maxChildren) throw new AppError('LIMIT', '父任务子会话额度耗尽')
      const id = (await createContextReference(this.options.storage, parent)).id
      const job: AgentJob = {
        id,
        parentSessionId: parent,
        sessionId: `agent:${parent}:${id}`,
        profile,
        status: 'running',
      }
      if (task) Object.assign(job, { parentTaskId: task.id })
      if (!isUndefined(input.collaboration))
        Object.assign(job, { collaboration: agentCollaboration(input.collaboration) })
      this.assertAvailable(job)
      await this.save(job)
      this.launch(job, input.task, input, signal)
      return structuredClone(job)
    })
  }
  public async resume(
    parent: string,
    id: string,
    input: AgentResume,
    signal: AbortSignal
  ): Promise<AgentJob> {
    return this.lock(async () => {
      signal.throwIfAborted()
      if (!input.input?.trim()) throw new AppError('VALIDATION', '续跑需要输入')
      const prior = await this.status(parent, id)
      if (prior.parentTaskId !== (await this.options.storage.loadMetadata(parent))?.task?.id)
        throw new AppError('CONFLICT', '子任务属于先前逻辑任务，不能隐式续跑')
      const {
        error: _error,
        result: _result,
        delivery: _delivery,
        pending: _pending,
        ...rest
      } = prior
      const job: AgentJob = { ...rest, status: 'running', profile: input.profile ?? prior.profile }
      if (!isUndefined(input.collaboration))
        Object.assign(job, { collaboration: agentCollaboration(input.collaboration) })
      this.assertAvailable(job)
      await this.save(job)
      this.failures.delete(job.sessionId)
      this.launch(
        job,
        { text: input.input, origin: { kind: 'parent', sessionId: parent } },
        { task: input.input, profile: job.profile, materials: input.materials },
        signal
      )
      return structuredClone(job)
    })
  }
  public async status(parent: string, id: string): Promise<AgentJob> {
    const live = this.active.get(`agent:${parent}:${id}`)
    if (live) {
      if (live.job.parentSessionId !== parent)
        throw new AppError('PERMISSION', '子运行不属于当前父任务')
      return structuredClone(live.job)
    }
    const snapshot = await this.options.storage.selectSnapshot(parent, [
      { title: `act:child:${id}`, latest: true },
    ])
    const record = snapshot?.records[0]
    if (!record) {
      // 先找本父会话的持久记录；另一个父会话的同名短 id 不能遮住它。
      if ([...this.active.values()].some((item) => item.job.id === id))
        throw new AppError('PERMISSION', '子运行不属于当前父任务')
      throw new AppError('NOT_FOUND', '子运行不存在或不在当前范围')
    }
    const job = JSON.parse((await this.options.storage.get(parent, record.objectId))!) as AgentJob
    return job.status === 'running' || job.status === 'waiting'
      ? { ...job, status: 'interrupted', pending: [] }
      : job
  }
  public async wait(parent: string, id: string, signal: AbortSignal): Promise<AgentJob> {
    const job = await this.status(parent, id)
    const live = this.active.get(job.sessionId)
    const failure = this.failures.get(job.sessionId)
    if (failure?.parent === parent) this.assertNoFailure(job.sessionId)
    while (live && this.active.get(job.sessionId) === live && !live.job.pending?.length) {
      const revision = this.revisions.get(parent) ?? 0
      await this.waitChange(parent, revision, signal)
      const failed = this.failures.get(job.sessionId)
      if (failed) this.assertNoFailure(job.sessionId)
    }
    signal.throwIfAborted()
    return this.status(parent, id)
  }
  public async reply(parent: string, id: string, requestId: string, value: unknown): Promise<void> {
    const job = await this.status(parent, id)
    const live = this.active.get(job.sessionId)
    const request = live?.job.pending?.find((item) => item.id === requestId)
    if (!live?.session || !request || live.replying.has(requestId))
      throw new AppError('CONFLICT', '子运行请求已结束、被回答或需要中断恢复')
    live.replying.add(requestId)
    try {
      await live.session.answer({ id: request.id, runId: request.runId, value })
      // 等到原事件流把回答持久化到父任务，随后 wait 不会再次返回同一请求。
      while (
        this.active.get(job.sessionId) === live &&
        live.job.pending?.some((item) => item.id === requestId)
      )
        await this.waitChange(parent, this.revisions.get(parent) ?? 0, live.controller.signal)
      this.assertNoFailure(job.sessionId)
    } finally {
      live.replying.delete(requestId)
    }
  }
  public async send(
    parent: string,
    id: string,
    input: ActInput | string,
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted()
    const job = await this.status(parent, id)
    const live = this.active.get(job.sessionId)
    if (!live) throw guidanceUnavailable(job)
    const waiting = signal
      ? AbortSignal.any([signal, live.controller.signal])
      : live.controller.signal
    await waitWithSignal(live.ready, waiting)
    waiting.throwIfAborted()
    if (!live.accepting || !live.session || this.active.get(job.sessionId) !== live)
      throw guidanceUnavailable(await this.status(parent, id))
    await live.session.steer({
      ...(isString(input) ? { text: input } : input),
      origin: { kind: 'parent', sessionId: parent },
    })
  }
  public async cancel(parent: string, id: string): Promise<AgentJob> {
    const job = await this.status(parent, id)
    const live = this.active.get(job.sessionId)
    if (live) await this.stop(live)
    this.assertNoFailure(job.sessionId)
    return this.status(parent, id)
  }
  public async cancelParent(parent: string): Promise<void> {
    await this.gate
    await Promise.all(
      [...this.active.values()]
        .filter((x) => x.job.parentSessionId === parent)
        .map((x) => this.stop(x))
    )
    const failures = [
      ...new Set(
        [...this.failures.values()].filter((x) => x.parent === parent).flatMap((x) => x.errors)
      ),
    ]
    if (!isEmpty(failures))
      throw AppError.withFields(
        'UNAVAILABLE',
        `子运行收尾失败：${failures.map(String).join('; ')}`,
        {
          errors: [...failures],
        }
      )
  }
  public async close(): Promise<void> {
    this.closed = true
    await this.gate
    await Promise.all([...this.active.values()].map((x) => this.stop(x)))
    const failures = [...new Set([...this.failures.values()].flatMap((x) => x.errors))]
    if (!isEmpty(failures))
      throw AppError.withFields(
        'UNAVAILABLE',
        `子运行收尾失败：${failures.map(String).join('; ')}`,
        {
          errors: [...failures],
        }
      )
  }
  private async stop(live: ActiveAgentJob): Promise<void> {
    live.controller.abort()
    try {
      live.session?.cancel()
    } catch (error) {
      this.recordFailure(live.job, error)
    }
    try {
      await live.promise
    } catch (error) {
      this.recordFailure(live.job, error)
    }
  }
  private recordFailure(job: AgentJob, error: unknown): void {
    const prior = this.failures.get(job.sessionId)
    if (prior?.errors.includes(error)) return
    this.failures.set(job.sessionId, {
      parent: job.parentSessionId,
      errors: [...(prior?.errors ?? []), error],
    })
  }
  private assertNoFailure(sessionId: string): void {
    const failure = this.failures.get(sessionId)
    if (!failure) return
    if (failure.errors.length === 1) throw failure.errors[0]
    throw AppError.withFields(
      'UNAVAILABLE',
      `子运行收尾失败：${failure.errors.map(String).join('; ')}`,
      { errors: [...failure.errors] }
    )
  }
  private assertAvailable(job: AgentJob): void {
    if (
      this.closed ||
      this.active.size >= this.options.concurrency ||
      this.active.has(job.sessionId)
    )
      throw new AppError('CONFLICT', '子运行并发额度耗尽或重复激活')
    assertAgentCollaborationAvailable(
      job,
      [...this.active.values()].map(({ job }) => job)
    )
  }
  private launch(
    job: AgentJob,
    input: string | ActInput,
    request: Optional<AgentStart>,
    signal: AbortSignal
  ): void {
    const controller = new AbortController()
    const abort = () => controller.abort(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    let resolveReady!: () => void
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve
    })
    const live: ActiveAgentJob = {
      job,
      controller,
      ready,
      accepting: false,
      replying: new Set(),
      promise: Promise.resolve(),
    }
    this.active.set(job.sessionId, live)
    live.promise = (async () => {
      const context = createContextRuntime({
        sessionId: job.parentSessionId,
        storage: this.options.storage,
      })
      const events: ActRunEvent[] = []
      let omittedEvents = 0
      let finished: AgentJob
      let diagnostic: Optional<string>
      try {
        live.session = await this.options.open(structuredClone(job), request, controller.signal)
        controller.signal.throwIfAborted()
        let ended = false
        for await (const event of live.session.submit(input, controller.signal)) {
          ended ||=
            event.type === 'state' &&
            ['completed', 'cancelled', 'failed', 'context_blocked'].includes(event.status)
          live.accepting = !ended
          resolveReady()
          // 停止原因独立于有界事件正文保留；后续已接受回合或成功核查清除已恢复的诊断。
          if (event.type === 'error' || event.type === 'stalled') diagnostic = event.message
          else if (event.type === 'state' && event.pause) diagnostic = event.pause.message
          else if (event.type === 'accepted') diagnostic = undefined
          else if (event.type === 'completion')
            diagnostic = event.completed ? undefined : event.reason
          if (event.type === 'interaction') {
            const next: AgentJob = {
              ...live.job,
              status: 'waiting',
              pending: [...(live.job.pending ?? []), event.request],
            }
            await this.save(next)
            live.job = next
            this.notify(job.parentSessionId)
          } else if (event.type === 'answer') {
            const pending = live.job.pending?.filter((item) => item.id !== event.id) ?? []
            const next: AgentJob = {
              ...live.job,
              status: pending.length ? 'waiting' : 'running',
              pending,
            }
            await this.save(next)
            live.job = next
            this.wake(job.parentSessionId)
          }
          // 正文与最终验收进入摘要引用；完整逐事件历史已由子 ActRunService 持久化。
          if (
            event.type === 'accepted' ||
            event.type === 'completion' ||
            event.type === 'error' ||
            event.type === 'stalled' ||
            event.type === 'state'
          )
            omittedEvents += appendChildEvent(events, event)
        }
        const state = events.findLast((e) => e.type === 'state')
        const status = state?.type === 'state' ? state.status : 'failed'
        finished = {
          ...job,
          status:
            status === 'completed'
              ? 'completed'
              : status === 'waiting'
                ? 'waiting'
                : status === 'cancelled'
                  ? 'cancelled'
                  : 'failed',
        }
        if (status !== 'completed' && !isUndefined(diagnostic))
          finished = { ...finished, error: diagnostic }
      } catch (error) {
        finished = {
          ...job,
          status: controller.signal.aborted ? 'cancelled' : 'failed',
          error: String(error),
        }
      } finally {
        live.accepting = false
      }
      {
        try {
          await live.session?.close()
          const result = await context.append({
            kind: 'note',
            title: 'act:child-result',
            body: JSON.stringify({
              job: finished,
              events,
              omittedEvents,
              eventSource: { sessionId: job.sessionId, after: 0 },
            }),
          })
          finished = { ...finished, result: result.ref }
          if (this.options.deliver)
            Object.assign(finished, {
              delivery: await this.options.deliver(structuredClone(finished), { ...result.ref }),
            })
          await this.save(finished)
          live.job = finished
        } catch (error) {
          this.recordFailure(job, error)
          throw error
        } finally {
          resolveReady()
          signal.removeEventListener('abort', abort)
          this.active.delete(job.sessionId)
          this.notify(job.parentSessionId)
        }
      }
    })()
    // 调度器保存失败也被 wait/close 观察，避免进程级未处理拒绝。
    void live.promise.catch(() => {
      Log.tag('ActRuntime').debug('AgentSupervisor 已进入异常处理或降级分支')
    })
  }
  private notify(parent: string): void {
    this.revisions.set(parent, (this.revisions.get(parent) ?? 0) + 1)
    this.wake(parent)
  }
  private wake(parent: string): void {
    for (const listener of this.listeners.get(parent) ?? []) listener()
  }
  private async waitChange(parent: string, revision: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    let wake!: () => void
    const changed = new Promise<void>((resolve) => {
      wake = resolve
    })
    const listeners = this.listeners.get(parent) ?? new Set<() => void>()
    listeners.add(wake)
    this.listeners.set(parent, listeners)
    try {
      if ((this.revisions.get(parent) ?? 0) !== revision) return
      await waitWithSignal(changed, signal)
    } finally {
      listeners.delete(wake)
      if (!listeners.size) this.listeners.delete(parent)
    }
  }
  private async save(job: AgentJob): Promise<void> {
    await createContextRuntime({
      sessionId: job.parentSessionId,
      storage: this.options.storage,
    }).append({ kind: 'audit', title: `act:child:${job.id}`, body: JSON.stringify(job) })
  }
  private async lock<T>(run: () => Promise<T>): Promise<T> {
    const value = this.gate.then(run)
    this.gate = value.catch(() => {
      Log.tag('ActRuntime').debug('AgentSupervisor 已进入异常处理或降级分支')
    })
    return value
  }
}
/** 配置有界子任务调度，执行工厂由上层注入。 */
export function createAgentSupervisor(options: AgentSupervisorOptions): AgentSupervisorApi {
  return new AgentSupervisor(options)
}
