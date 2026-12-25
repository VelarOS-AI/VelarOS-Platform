import { waitWithSignal } from '@velaros-ai/core'
import type { CodeSurfaceOutcome } from '@velaros-ai/script'

/** 运行时未结算的调用。队列拥有执行槽，登记表拥有取消与等待关系。 */
export interface SessionExecutionsApi {
  /** 后台失败持续到显式恢复。 */
  readonly failed: boolean
  /** 记录首次失败并唤醒已订阅的决策窗口。 */
  fail(error: unknown): void
  /** 等待前和交付前都核对持久化失败。 */
  assertHealthy(): void
  /** 中断恢复成功后清除旧失败。 */
  resetFailure(): void
  /** 是否有活动执行。 */
  activeNow(id?: string): boolean
  /** 登记一次执行直到 finally。 */
  activate(id: string, pending: Promise<CodeSurfaceOutcome>, controller: AbortController): void
  /** 注销执行。 */
  finish(id: string): void
  /** 登记整批取消信号。 */
  attach(controller: AbortController): void
  /** 结束整批取消权。 */
  detach(controller: AbortController): void
  /** 本批应等待的既有任务。 */
  ids(parallelOnly?: boolean): Set<string>
  /** 有未决任务。 */
  busy(parallelOnly?: boolean): boolean
  /** 读取单个未决任务。 */
  pending(id: string): Optional<Promise<void>>
  /** 登记后台任务。 */
  register(id: string, pending: Promise<void>, parallel: boolean): void
  /** 后台任务已完成。 */
  settle(id: string): void
  /** 唤醒符合条件的决策窗口。 */
  notify(id?: string, resultRef?: string): void
  /** 按当前决策窗口等进度。 */
  waitProgress(
    signal: AbortSignal,
    accept?: (id: string, resultRef?: string) => boolean
  ): Promise<void>
  /** 停止执行并等待实际收束。 */
  stopPrograms(): Promise<void>
  /** 跟踪外部读取。 */
  trackHostOperation<T>(operation: Promise<T>): Promise<T>
  /** 等待关闭前已经发出的读取。 */
  drainHost(): Promise<void>
}

export class SessionExecutions implements SessionExecutionsApi {
  private readonly progressWaiters = new Set<(id?: string, resultRef?: string) => void>()
  private readonly active = new Map<
    string,
    { pending: Promise<CodeSurfaceOutcome>; controller: AbortController }
  >()
  private readonly jobs = new Map<string, { pending: Promise<void>; parallel: boolean }>()
  private readonly batchControllers = new Set<AbortController>()
  private readonly hostOperations = new Set<Promise<unknown>>()

  private failure?: { error: unknown }
  public get failed(): boolean {
    return !!this.failure
  }
  public fail(error: unknown): void {
    this.failure ??= { error }
    this.notify()
  }
  public assertHealthy(): void {
    if (this.failure) throw this.failure.error
  }
  public resetFailure(): void {
    this.failure = undefined
  }

  public activeNow(id?: string): boolean {
    return id === undefined ? this.active.size > 0 : this.active.has(id)
  }
  public activate(
    id: string,
    pending: Promise<CodeSurfaceOutcome>,
    controller: AbortController
  ): void {
    this.active.set(id, { pending, controller })
  }
  public finish(id: string): void {
    this.active.delete(id)
  }
  public attach(controller: AbortController): void {
    this.batchControllers.add(controller)
  }
  public detach(controller: AbortController): void {
    this.batchControllers.delete(controller)
  }
  public busy(parallelOnly = false): boolean {
    return parallelOnly ? [...this.jobs.values()].some((job) => job.parallel) : this.jobs.size > 0
  }
  public ids(parallelOnly = false): Set<string> {
    return new Set(
      [...this.jobs].filter(([, job]) => !parallelOnly || job.parallel).map(([id]) => id)
    )
  }
  public pending(id: string): Optional<Promise<void>> {
    return this.jobs.get(id)?.pending
  }
  public register(id: string, pending: Promise<void>, parallel: boolean): void {
    this.jobs.set(id, { pending, parallel })
  }
  public settle(id: string): void {
    this.jobs.delete(id)
  }
  public notify(id?: string, resultRef?: string): void {
    for (const wake of [...this.progressWaiters]) wake(id, resultRef)
  }
  public async drainHost(): Promise<void> {
    await Promise.allSettled([...this.hostOperations])
  }
  public async trackHostOperation<T>(operation: Promise<T>): Promise<T> {
    this.hostOperations.add(operation)
    try {
      return await operation
    } finally {
      this.hostOperations.delete(operation)
    }
  }

  /** 只订阅当前决策窗口。用户插话只解除订阅，不向未结束进程附加永久 Promise 回调。 */
  public async waitProgress(
    signal: AbortSignal,
    accept: (id: string, resultRef?: string) => boolean = () => true
  ): Promise<void> {
    signal.throwIfAborted()
    this.assertHealthy()
    if (!this.jobs.size) return
    let wake!: (id?: string, resultRef?: string) => void
    const event = new Promise<void>((resolve) => {
      wake = (id, resultRef) => {
        if (!id || accept(id, resultRef)) resolve()
      }
      this.progressWaiters.add(wake)
    })
    try {
      await waitWithSignal(event, signal)
      this.assertHealthy()
    } finally {
      this.progressWaiters.delete(wake)
    }
  }

  public async stopPrograms(): Promise<void> {
    for (const controller of this.batchControllers) controller.abort()
    for (const item of this.active.values()) item.controller.abort()
    await Promise.allSettled([
      ...[...this.jobs.values()].map((job) => job.pending),
      ...[...this.active.values()].map((item) => item.pending),
    ])
  }
}
