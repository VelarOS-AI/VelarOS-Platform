import type { ConsoleMethod, ConsoleStreamState } from '../types/logging.js'
import { resolveConsoleStream } from '../utils/console-stream.js'

/** 记录控制台输出流的故障状态。 */
export interface ConsoleStreamGuardApi {
  /** 确认该输出流仍然可写，并登记异步故障处理。 */
  prepare(method: ConsoleMethod): boolean
  /** 将发生同步故障的流标为不可写。 */
  markFaulted(method: ConsoleMethod): void
  /** 输出一条 transport 故障诊断。 */
  reportFailure(transportId: string, error: unknown): void
}

class ConsoleStreamGuard implements ConsoleStreamGuardApi {
  private readonly states = new WeakMap<object, ConsoleStreamState>()
  public prepare(method: ConsoleMethod): boolean {
    const stream = resolveConsoleStream(method)
    if (!stream || typeof stream !== 'object') return true
    let state = this.states.get(stream)
    if (!state) {
      state = { faulted: false }
      this.states.set(stream, state)
      stream.on?.('error', () => {
        state!.faulted = true
      })
    }
    return !state.faulted && stream.destroyed !== true && stream.writableEnded !== true
  }

  public markFaulted(method: ConsoleMethod): void {
    const stream = resolveConsoleStream(method)
    if (!stream || typeof stream !== 'object') return
    const state = this.states.get(stream) ?? { faulted: false }
    state.faulted = true
    this.states.set(stream, state)
  }

  public reportFailure(transportId: string, error: unknown): void {
    if (!this.prepare('error')) return
    try {
      console.error('[ERR] [LogRuntime] transport failed', { transportId, error })
    } catch {
      this.markFaulted('error')
      // 同 writeToConsole：控制台写入失败（EIO/EPIPE）不再向上抛。
    }
  }
}

/** 同一个原生流仅登记一次故障监听。 */
export const consoleStreamGuard: ConsoleStreamGuardApi = new ConsoleStreamGuard()
