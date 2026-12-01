export type TimerScopeKind = 'animation-frame' | 'interval' | 'timeout'

export type TimerCallback = () => void
export type AnimationFrameCallback = (time: number) => void

export interface TimerHost {
  setTimeout(callback: TimerCallback, delayMs: number): unknown
  clearTimeout(handle: unknown): void
  setInterval(callback: TimerCallback, delayMs: number): unknown
  clearInterval(handle: unknown): void
  requestAnimationFrame?: (callback: AnimationFrameCallback) => number
  cancelAnimationFrame?: (handle: number) => void
}

export interface TimerScopeOptions {
  host?: Partial<TimerHost>
  name?: string
}

export interface TimerTaskOptions {
  label?: string
  signal?: AbortSignal
  unref?: boolean
}

export interface TimerTimeoutOptions extends TimerTaskOptions {
  timeoutMessage?: string
}

export interface TimerLease {
  readonly active: boolean
  readonly id: number
  readonly kind: TimerScopeKind
  readonly label?: string
  cancel(): boolean
  dispose(): void
}

export type DebouncedTimerCallback<Args extends unknown[]> = ((...args: Args) => void) & {
  readonly pending: boolean
  cancel(): boolean
  dispose(): void
  flush(): void
}

export interface TimerRecord {
  abortCleanup?: () => void
  cancelNative: () => void
  kind: TimerScopeKind
  label?: string
}

export interface NativeTimerWithUnref {
  unref?: () => void
}
