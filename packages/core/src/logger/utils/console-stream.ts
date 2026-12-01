import type { ConsoleMethod, GuardedConsoleStream } from '../types/logging.js'

/** 取得该日志级别要写的原生输出流。 */
export function resolveConsoleStream(method: ConsoleMethod): GuardedConsoleStream | null {
  const runtimeProcess = (
    globalThis as typeof globalThis & {
      process?: { stdout?: GuardedConsoleStream; stderr?: GuardedConsoleStream }
    }
  ).process
  return method === 'warn' || method === 'error'
    ? (runtimeProcess?.stderr ?? null)
    : (runtimeProcess?.stdout ?? null)
}
