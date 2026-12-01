import { isFunction, isObject, isPresent } from '../data/typeGuards.js'
import { createAbortError, createTimeoutError } from '../data/named-error.js'
import type {
  AnimationFrameCallback,
  NativeTimerWithUnref,
  TimerHost,
  TimerLease,
} from '../../types/timers.js'

/** 从当前运行环境取得计时器。 */
function getDefaultTimerHost(): TimerHost {
  const runtime = globalThis as typeof globalThis & Partial<TimerHost>
  return {
    setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
    clearTimeout: (handle) =>
      globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
    setInterval: (callback, delayMs) => globalThis.setInterval(callback, delayMs),
    clearInterval: (handle) =>
      globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>),
    requestAnimationFrame: runtime.requestAnimationFrame?.bind(globalThis),
    cancelAnimationFrame: runtime.cancelAnimationFrame?.bind(globalThis),
  }
}

/** 取出并绑定注入的计时器方法。 */
function readHostMethod<Host extends object, Key extends keyof Host>(
  host: Host,
  key: Key
): Host[Key] {
  const value = host[key]
  return isFunction(value) ? value.bind(host) : value
}

/**
 * 逐方法取注入宿主，缺席回落运行时默认。
 *
 * 注入方法一律经 {@link readHostMethod} 绑定回 source，测试替身写成对象方法也不会丢 `this`。
 */
export function buildTimerHost(override?: Partial<TimerHost>): TimerHost {
  const defaults = getDefaultTimerHost()
  const source: Partial<TimerHost> = override ?? {}

  return {
    setTimeout: readHostMethod(source, 'setTimeout') ?? defaults.setTimeout,
    clearTimeout: readHostMethod(source, 'clearTimeout') ?? defaults.clearTimeout,
    setInterval: readHostMethod(source, 'setInterval') ?? defaults.setInterval,
    clearInterval: readHostMethod(source, 'clearInterval') ?? defaults.clearInterval,
    requestAnimationFrame:
      readHostMethod(source, 'requestAnimationFrame') ?? defaults.requestAnimationFrame,
    cancelAnimationFrame:
      readHostMethod(source, 'cancelAnimationFrame') ?? defaults.cancelAnimationFrame,
  }
}

/** 把无效延迟归零。 */
export function normalizeDelay(delayMs: number): number {
  return Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0
}

/** 按需解除原生计时器对进程的保活。 */
export function maybeUnref(handle: unknown, enabled?: boolean): void {
  if (!enabled || !isPresent(handle) || !isObject(handle)) return

  const timer = handle as NativeTimerWithUnref
  timer.unref?.()
}

/** 构造计时任务的取消原因。 */
export function timerAbortError(): Error {
  return createAbortError('计时任务已被中止。')
}

/** 构造计时任务的超时原因。 */
export function timerTimeoutError(timeoutMs: number, message?: string): Error {
  return createTimeoutError(message ?? `任务已超过 ${normalizeDelay(timeoutMs)}ms 超时。`)
}

/** 让作用域任务随调用方信号取消。 */
export function bindAbortSignal(lease: TimerLease, signal: AbortSignal): () => void {
  const abort = (): void => {
    lease.cancel()
  }
  signal.addEventListener('abort', abort, { once: true })
  return () => signal.removeEventListener('abort', abort)
}
