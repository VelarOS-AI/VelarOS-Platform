/** 宿主可注入支持 AbortSignal 的 Fetch 实现。 */
export type FetchTransport = (url: string | URL, init?: RequestInit) => Promise<Response>

export interface FetchTimeoutOptions {
  readonly timeoutMs: number
  readonly timeoutMessage?: string
  readonly fetch?: FetchTransport
}
