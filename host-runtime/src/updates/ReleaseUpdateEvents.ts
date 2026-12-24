import { Log } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { TimerScope } from '@velaros-ai/velaros/core/utils/TimerScope'

const StreamTimeoutMs = 50_000
const MaxRetryMs = 60_000

export async function requestReleaseEvents(
  request: typeof fetch,
  url: string,
  signal: AbortSignal,
  accessToken?: string
): Promise<Response> {
  const connect = new AbortController()
  const timers = new TimerScope({ name: 'ReleaseUpdateConnect' })
  timers.after(8_000, () => connect.abort())
  try {
    const headers = new Headers({ Accept: 'text/event-stream' })
    if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`)
    return await request(url, {
      headers,
      signal: AbortSignal.any([signal, connect.signal]),
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    })
  } finally {
    timers.dispose()
  }
}

export function isReleaseEventStream(response: Response): boolean {
  return (
    response.ok &&
    response.body !== null &&
    /^text\/event-stream(?:\s*;|$)/iu.test(response.headers.get('content-type') ?? '')
  )
}

/** Cloud sends an invalidation on connection and whenever the current release changes. */
export class ReleaseUpdateEvents {
  readonly #timers = new TimerScope({ name: 'ReleaseUpdateEvents' })
  #running = false
  #disposed = false
  #attempt?: AbortController
  #retry?: ReturnType<TimerScope['after']>
  #retryMs = 1_000
  #reconciling = false
  #invalidated = false

  public constructor(
    private readonly open: (signal: AbortSignal) => Promise<Response>,
    private readonly reconcile: () => Promise<unknown>,
    private readonly handleStreamError: (error: unknown) => void
  ) {}

  public get hasPendingRelease(): boolean {
    return this.#invalidated
  }

  public start(): void {
    if (this.#running || this.#disposed) return
    this.#running = true
    this.reconnect()
  }

  public reconnect(): void {
    if (!this.#running || this.#disposed) return
    this.#retry?.dispose()
    this.#attempt?.abort()
    const attempt = new AbortController()
    this.#attempt = attempt
    void this.#consume(attempt)
  }

  public dispose(): void {
    this.#disposed = true
    this.#attempt?.abort()
    this.#timers.dispose()
  }

  async #consume(attempt: AbortController): Promise<void> {
    let heartbeat = this.#timers.after(StreamTimeoutMs, () => attempt.abort(), { unref: true })
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    const cancel = (): void => {
      void reader?.cancel().catch((error: unknown) => {
        Log.tag('ReleaseUpdateEvents').debug('关闭更新事件流失败', { error })
      })
    }
    try {
      const response = await this.open(attempt.signal)
      reader = response.body?.getReader()
      attempt.signal.addEventListener('abort', cancel, { once: true })
      if (!reader || !isReleaseEventStream(response)) {
        throw new AppError(
          'NETWORK',
          `Update event stream returned HTTP ${response.status} or an invalid body.`
        )
      }
      const decoder = new TextDecoder()
      let buffer = ''
      let releaseEvent = false
      while (!attempt.signal.aborted) {
        const { value, done } = await reader.read()
        if (done || attempt.signal.aborted) break
        heartbeat.dispose()
        heartbeat = this.#timers.after(StreamTimeoutMs, () => attempt.abort(), { unref: true })
        buffer += decoder.decode(value, { stream: true })
        let newline = buffer.indexOf('\n')
        while (newline !== -1) {
          if (newline > 8_192)
            throw new AppError('PROTOCOL', 'Update event stream line is too long.')
          const line = buffer.slice(0, newline).replace(/\r$/u, '')
          buffer = buffer.slice(newline + 1)
          if (line === ': heartbeat') this.#retryMs = 1_000
          if (line === 'event: release') releaseEvent = true
          if (!line) {
            if (releaseEvent) {
              this.#invalidate()
            }
            releaseEvent = false
          }
          newline = buffer.indexOf('\n')
        }
        if (buffer.length > 8_192)
          throw new AppError('PROTOCOL', 'Update event stream line is too long.')
      }
    } catch (error) {
      if (!attempt.signal.aborted && !this.#disposed) this.handleStreamError(error)
    } finally {
      heartbeat.dispose()
      attempt.signal.removeEventListener('abort', cancel)
      cancel()
      reader?.releaseLock()
      if (!this.#disposed && this.#attempt === attempt) this.#scheduleRetry()
    }
  }

  #scheduleRetry(): void {
    this.#retry?.dispose()
    const delay = this.#retryMs + Math.floor((Math.random() * this.#retryMs) / 4)
    this.#retryMs = Math.min(MaxRetryMs, this.#retryMs * 2)
    this.#retry = this.#timers.after(delay, () => this.reconnect(), { unref: true })
  }

  #invalidate(): void {
    this.#invalidated = true
    if (!this.#reconciling) void this.#reconcile()
  }

  async #reconcile(): Promise<void> {
    this.#reconciling = true
    let attempt = this.#attempt
    try {
      while (this.#invalidated && !this.#disposed) {
        this.#invalidated = false
        attempt = this.#attempt
        await this.reconcile()
      }
    } catch (error) {
      if (!this.#disposed && this.#attempt === attempt) {
        this.handleStreamError(error)
        attempt?.abort()
      }
    } finally {
      this.#reconciling = false
      if (this.#invalidated && !this.#disposed && this.#attempt !== attempt) this.#invalidate()
    }
  }
}
