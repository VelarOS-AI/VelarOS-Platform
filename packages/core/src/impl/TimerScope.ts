import { AppError } from './AppError.js'
import { isPresent } from '../utils/data/typeGuards.js'
import {
  bindAbortSignal,
  buildTimerHost,
  normalizeDelay,
  maybeUnref,
  timerAbortError,
  timerTimeoutError,
} from '../utils/io/timer-host.js'
import type {
  AnimationFrameCallback,
  DebouncedTimerCallback,
  TimerCallback,
  TimerHost,
  TimerLease,
  TimerRecord,
  TimerScopeKind,
  TimerScopeOptions,
  TimerTaskOptions,
  TimerTimeoutOptions,
} from '../types/timers.js'

/** 计时作用域的实例操作。 */
export interface TimerScopeApi {
  /** 作用域是否已释放。 */
  readonly isDisposed: boolean
  /** 当前登记的任务数。 */
  readonly size: number
  /** 创建随父作用域释放的子作用域。 */
  child(name?: string): TimerScope
  /** 登记一个延迟任务。 */
  after(delayMs: number, callback: TimerCallback, options?: TimerTaskOptions): TimerLease
  /** 登记一个周期任务。 */
  every(intervalMs: number, callback: TimerCallback, options?: TimerTaskOptions): TimerLease
  /** 登记下一帧任务。 */
  nextFrame(callback: AnimationFrameCallback, options?: TimerTaskOptions): TimerLease
  /** 等待指定时间。 */
  sleep(delayMs: number, options?: TimerTaskOptions): Promise<void>
  /** 等待带取消信号的有期限操作。 */
  withTimeout<T>(
    timeoutMs: number,
    task: (signal: AbortSignal) => T | Promise<T>,
    options?: TimerTimeoutOptions
  ): Promise<T>
  /** 创建归属于本作用域的防抖回调。 */
  debounce<Args extends unknown[]>(
    delayMs: number,
    callback: (...args: Args) => void,
    options?: TimerTaskOptions
  ): DebouncedTimerCallback<Args>
  /** 取消指定种类或全部任务。 */
  cancelAll(kind?: TimerScopeKind): void
  /** 释放本作用域及其子作用域。 */
  dispose(): void
}

/** 按生命周期作用域托管延迟、重复任务、下一帧任务和超时控制。 */
class TimerScope implements TimerScopeApi {
  private readonly childScopes = new Set<TimerScope>()
  private readonly disposeController = new AbortController()
  private readonly host: TimerHost
  private readonly name: string
  private readonly records = new Map<number, TimerRecord>()
  private disposed = false
  private nextId = 1
  private parent?: TimerScope

  /** 创建临时作用域执行一次可取消延迟，结束后自动释放。 */
  public static async sleep(delayMs: number, options: TimerTaskOptions = {}): Promise<void> {
    const scope = new TimerScope({ name: options.label ?? 'TimerScope.sleep' })
    try {
      await scope.sleep(delayMs, options)
    } finally {
      scope.dispose()
    }
  }

  constructor(options: TimerScopeOptions = {}) {
    this.host = buildTimerHost(options.host)
    this.name = options.name ?? 'TimerScope'
  }

  /** 返回作用域是否已经释放。 */
  get isDisposed(): boolean {
    return this.disposed
  }

  /** 返回当前作用域里仍存活的计时任务数量。 */
  get size(): number {
    return this.records.size
  }

  /** 创建子作用域；父作用域释放时会自动释放全部子作用域。 */
  public child(name?: string): TimerScope {
    this.assertActive()
    const scope = new TimerScope({
      host: this.host,
      name: name ? `${this.name}.${name}` : `${this.name}.child`,
    })
    scope.parent = this
    this.childScopes.add(scope)
    return scope
  }

  /** 在指定延迟后执行一次任务，并返回可取消 lease。 */
  public after(
    delayMs: number,
    callback: TimerCallback,
    options: TimerTaskOptions = {}
  ): TimerLease {
    this.assertActive()
    const id = this.createId()
    const nativeHandle = this.host.setTimeout(() => {
      const record = this.takeRecord(id)
      if (!record) return

      record.abortCleanup?.()
      callback()
    }, normalizeDelay(delayMs))

    maybeUnref(nativeHandle, options.unref)
    return this.track(id, 'timeout', () => this.host.clearTimeout(nativeHandle), options)
  }

  /** 按固定间隔重复执行任务，并返回可取消 lease。 */
  public every(
    intervalMs: number,
    callback: TimerCallback,
    options: TimerTaskOptions = {}
  ): TimerLease {
    this.assertActive()
    const id = this.createId()
    const nativeHandle = this.host.setInterval(callback, normalizeDelay(intervalMs))

    maybeUnref(nativeHandle, options.unref)
    return this.track(id, 'interval', () => this.host.clearInterval(nativeHandle), options)
  }

  /** 在下一帧执行任务；只使用原生 requestAnimationFrame，不做 timeout 模拟。 */
  public nextFrame(callback: AnimationFrameCallback, options: TimerTaskOptions = {}): TimerLease {
    this.assertActive()
    this.assertAnimationFrameSupport()
    const id = this.createId()
    const nativeHandle = this.host.requestAnimationFrame?.((time) => {
      const record = this.takeRecord(id)
      if (!record) return

      record.abortCleanup?.()
      callback(time)
    })

    return this.track(
      id,
      'animation-frame',
      () => this.host.cancelAnimationFrame?.(Number(nativeHandle)),
      options
    )
  }

  /** 返回一个跟随作用域释放或 AbortSignal 中止的延迟 Promise。 */
  public sleep(delayMs: number, options: TimerTaskOptions = {}): Promise<void> {
    this.assertActive()
    if (options.signal?.aborted) return Promise.reject(timerAbortError())

    return new Promise((resolve, reject) => {
      let settled = false
      let lease: Nullable<TimerLease> = null
      const cleanup = (): void => {
        this.disposeController.signal.removeEventListener('abort', abort)
        options.signal?.removeEventListener('abort', abort)
      }
      const abort = (): void => {
        if (settled) return

        settled = true
        lease?.cancel()
        cleanup()
        reject(timerAbortError())
      }

      this.disposeController.signal.addEventListener('abort', abort, { once: true })
      options.signal?.addEventListener('abort', abort, { once: true })
      lease = this.after(
        delayMs,
        () => {
          if (settled) return

          settled = true
          cleanup()
          resolve()
        },
        {
          ...options,
          signal: undefined,
        }
      )
    })
  }

  /** 为异步任务创建独立超时信号，超时、外部中止或作用域释放都会结束等待方。 */
  public async withTimeout<T>(
    timeoutMs: number,
    task: (signal: AbortSignal) => Promise<T> | T,
    options: TimerTimeoutOptions = {}
  ): Promise<T> {
    this.assertActive()
    if (options.signal?.aborted) {
      throw timerAbortError()
    }

    const controller = new AbortController()
    // 外部中止与作用域释放走同一条中止转发：两个来源、同一语义，不需要两份回调。
    const relayAbort = (): void => {
      controller.abort(timerAbortError())
    }
    options.signal?.addEventListener('abort', relayAbort, { once: true })
    this.disposeController.signal.addEventListener('abort', relayAbort, { once: true })

    const timeout = this.after(
      timeoutMs,
      () => {
        controller.abort(timerTimeoutError(timeoutMs, options.timeoutMessage))
      },
      {
        ...options,
        signal: undefined,
      }
    )
    let rejectAbort!: (reason: unknown) => void
    const abortWaiter = new Promise<never>((_, reject) => {
      rejectAbort = reject
    })
    const onAbort = (): void => rejectAbort(controller.signal.reason ?? timerAbortError())
    controller.signal.addEventListener('abort', onAbort, { once: true })

    try {
      return await Promise.race([(async () => task(controller.signal))(), abortWaiter])
    } finally {
      controller.signal.removeEventListener('abort', onAbort)
      options.signal?.removeEventListener('abort', relayAbort)
      this.disposeController.signal.removeEventListener('abort', relayAbort)
      timeout.cancel()
    }
  }

  /** 创建防抖回调；调用方不需要保存原生 timeout handle。 */
  public debounce<Args extends unknown[]>(
    delayMs: number,
    callback: (...args: Args) => void,
    options: TimerTaskOptions = {}
  ): DebouncedTimerCallback<Args> {
    let lease: Nullable<TimerLease> = null
    let latestArgs: Nullable<Args> = null

    const cancel = (): boolean => {
      latestArgs = null
      const cancelled = !!lease?.cancel()
      lease = null
      return cancelled
    }
    const flush = (): void => {
      if (!isPresent(latestArgs)) return

      const args = latestArgs
      lease?.cancel()
      lease = null
      latestArgs = null
      callback(...args)
    }
    const debounced = ((...args: Args): void => {
      latestArgs = args
      lease?.cancel()
      lease = this.after(delayMs, flush, options)
    }) as DebouncedTimerCallback<Args>

    Object.defineProperty(debounced, 'pending', {
      get: () => !!lease?.active,
    })
    debounced.cancel = cancel
    debounced.dispose = () => {
      cancel()
    }
    debounced.flush = flush
    return debounced
  }

  /** 按类型或全部取消当前作用域中的任务。 */
  public cancelAll(kind?: TimerScopeKind): void {
    for (const [id, record] of [...this.records]) {
      if (kind && record.kind !== kind) {
        continue
      }

      this.cancelRecord(id, record.kind)
    }
  }

  /** 释放作用域和所有子作用域。 */
  public dispose(): void {
    if (this.disposed) return

    this.disposed = true
    this.disposeController.abort(timerAbortError())
    for (const child of [...this.childScopes]) {
      child.dispose()
    }
    this.childScopes.clear()
    this.cancelAll()
    this.parent?.childScopes.delete(this)
    this.parent = undefined
  }

  private assertActive(): void {
    if (this.disposed) {
      throw new AppError('INVARIANT', `${this.name} 已释放。`)
    }
  }

  private assertAnimationFrameSupport(): void {
    if (!this.host.requestAnimationFrame || !this.host.cancelAnimationFrame) {
      throw new AppError('PLATFORM', `${this.name} 当前运行环境不支持原生 requestAnimationFrame。`)
    }
  }

  private cancelRecord(id: number, expectedKind?: TimerScopeKind): boolean {
    const record = this.records.get(id)
    if (!record || (expectedKind && record.kind !== expectedKind)) return false

    this.records.delete(id)
    record.abortCleanup?.()
    record.cancelNative()
    return true
  }

  private createId(): number {
    return this.nextId++
  }

  private createLease(id: number, kind: TimerScopeKind, label?: string): TimerLease {
    const scope = this
    return {
      id,
      kind,
      label,
      get active() {
        return scope.records.has(id)
      },
      cancel: () => scope.cancelRecord(id, kind),
      dispose: () => {
        scope.cancelRecord(id, kind)
      },
    }
  }

  private takeRecord(id: number): TimerRecord | undefined {
    const record = this.records.get(id)
    this.records.delete(id)
    return record
  }

  private track(
    id: number,
    kind: TimerScopeKind,
    cancelNative: () => void,
    options: TimerTaskOptions
  ): TimerLease {
    if (options.signal?.aborted) {
      cancelNative()
      return this.createLease(id, kind, options.label)
    }

    const lease = this.createLease(id, kind, options.label)
    let abortCleanup: (() => void) | undefined
    if (options.signal) {
      abortCleanup = bindAbortSignal(lease, options.signal)
    }
    this.records.set(id, {
      abortCleanup,
      cancelNative,
      kind,
      label: options.label,
    })
    return lease
  }
}

export { TimerScope }
