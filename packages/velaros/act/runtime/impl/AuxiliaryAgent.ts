import { AppError } from '@velaros-ai/core/error'
import type {
  ModelContinuation,
  ModelHistoryMessage,
  ModelTurnDelta,
  ModelTurnRequest,
} from '@velaros-ai/kernel'
import { modelRequestEncoder } from '@velaros-ai/kernel'
import { modelRequestDispatcher, type ModelDriver } from '@velaros-ai/model'
import { BriefLimits } from '../utils/tuning.js'

/** 一个阶段的一次作业独占历史，不跨用户输入、驱动或权限范围复用。 */
export interface AuxiliaryAgentApi {
  /** 编译下一轮请求时只需新增材料，保留已确认的完整前缀。 */
  readonly history: readonly ModelHistoryMessage[]
  /** 原生操作及回执必须作为一个整体确认。 */
  append(
    request: ModelTurnRequest,
    response: Extract<ModelHistoryMessage, { role: 'assistant' }>
  ): void
  /** 文本协议由调用方核验动作。只有确认继续时才把本轮追加到历史。 */
  text(
    request: ModelTurnRequest,
    beforeDispatch: () => Promise<void>,
    usage: (delta: Extract<ModelTurnDelta, { type: 'usage' }>) => void
  ): Promise<
    | { answer: string; finishReason: 'stop' | 'length'; oversized: boolean; accept(): void }
    | undefined
  >
}

class AuxiliaryAgent implements AuxiliaryAgentApi {
  private messages: ModelHistoryMessage[] = []
  constructor(
    private readonly driver: ModelDriver,
    private readonly signal: AbortSignal
  ) {}
  public get history() {
    return this.messages
  }
  public append(
    request: ModelTurnRequest,
    response: Extract<ModelHistoryMessage, { role: 'assistant' }>
  ) {
    this.signal.throwIfAborted()
    this.messages = [...modelRequestEncoder.messages(request), response]
  }
  public async text(
    request: ModelTurnRequest,
    beforeDispatch: () => Promise<void>,
    usage: (delta: Extract<ModelTurnDelta, { type: 'usage' }>) => void
  ): ReturnType<AuxiliaryAgentApi['text']> {
    const { driver, signal } = this
    signal.throwIfAborted()
    let answer = '',
      oversized = false
    let continuation: ModelContinuation | undefined
    let finishReason: 'stop' | 'length' | undefined
    for await (const delta of modelRequestDispatcher.stream(
      driver,
      request,
      signal,
      beforeDispatch
    )) {
      signal.throwIfAborted()
      if (delta.type === 'usage') {
        usage(delta)
        continue
      }
      if (finishReason) return
      if (delta.type === 'reasoning') continue
      if (delta.type === 'continuation') {
        continuation = delta.value
        continue
      }
      if (delta.type === 'finish' && (delta.reason === 'stop' || delta.reason === 'length')) {
        finishReason = delta.reason
        continue
      }
      if (delta.type !== 'text') return
      answer += delta.text
      if (answer.length > BriefLimits.answerChars) {
        oversized = true
        const half = BriefLimits.answerChars / 2
        answer = answer.slice(0, half) + '…' + answer.slice(1 - half)
      }
    }
    if (!finishReason || signal.aborted) return
    return {
      answer,
      finishReason,
      oversized,
      accept: () => {
        if (finishReason !== 'stop' || oversized)
          throw new AppError('PROTOCOL', '不能续接未完成的辅助响应')
        this.append(request, { role: 'assistant', content: answer, continuation })
      },
    }
  }
}

/** 为本次开场、整理或复盘创建独立的增量历史和响应接收器。 */
export function createAuxiliaryAgent(driver: ModelDriver, signal: AbortSignal): AuxiliaryAgentApi {
  return new AuxiliaryAgent(driver, signal)
}
