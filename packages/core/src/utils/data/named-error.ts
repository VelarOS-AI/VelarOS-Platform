import type { NamedErrorName } from '../../types/error.js'

/** 标准具名错误：有 DOMException 就用它，和 AbortSignal 的取消原因同一形状；调用方按 `error.name` 判断。 */
function createNamedError(message: string, name: NamedErrorName): Error {
  const runtime = globalThis as typeof globalThis & {
    DOMException?: new (message?: string, name?: string) => Error
  }
  if (runtime.DOMException) return new runtime.DOMException(message, name)
  const error = new Error(message)
  error.name = name
  return error
}

/** 取消错误（name 为 AbortError），用作 `controller.abort(...)` 的原因或取消后抛出。 */
export function createAbortError(message = '操作已取消。'): Error {
  return createNamedError(message, 'AbortError')
}

/** 超时错误（name 为 TimeoutError）。 */
export function createTimeoutError(message: string): Error {
  return createNamedError(message, 'TimeoutError')
}
