import { isString } from '@velaros-ai/core'
import { modelRequestEncoder, type ModelTurnRequest } from '@velaros-ai/kernel'

import type { ActImage } from '../types/act.js'

import { prompt } from './prompts.generated.js'

/** 按完整身份和重复次数核对附件；失效返回 undefined，仍有效的附件不在帧尾重复发送。 */
export function remainingFrameImages(
  current: readonly ActImage[],
  retained: readonly ActImage[]
): Optional<readonly ActImage[]> {
  const remaining = [...current]
  for (const image of retained) {
    const index = remaining.findIndex(
      (candidate) =>
        candidate.data === image.data &&
        candidate.mediaType === image.mediaType &&
        candidate.origin === image.origin &&
        candidate.label === image.label
    )
    if (index < 0) return undefined
    remaining.splice(index, 1)
  }
  return remaining
}

/**
 * 稳定材料与本轮协议分别编码；增量帧可沿用已核对的原生工具协议。
 */
export function framedRequest(
  request: ModelTurnRequest,
  frame: string,
  promptLanguage?: 'en' | 'zh',
  reuseProtocol = false
): ModelTurnRequest {
  return {
    ...request,
    promptLanguage,
    compiledPrompt: modelRequestEncoder.encode({ ...request, promptLanguage }),
    protocol: reuseProtocol
      ? ''
      : `${request.response.type === 'tools' ? prompt(promptLanguage, 'frame.heading.tools') : prompt(promptLanguage, 'frame.heading.text')}\n${frame}`,
  }
}

/** 请求里实际发送的文字字符数（UTF-16），用来把 token 窗口换算成投影的字符预算。 */
export function requestChars(request: ModelTurnRequest): number {
  return (
    request.instructions.length +
    (request.response.type === 'tools' ? JSON.stringify(request.response.tools).length : 0) +
    modelRequestEncoder
      .messages(request)
      .reduce(
        (sum, message) =>
          sum +
          (message.role === 'assistant' && message.toolExchange
            ? JSON.stringify(message.toolExchange).length
            : isString(message.content)
              ? message.content.length
              : message.content.reduce(
                  (parts, part) => parts + (part.type === 'text' ? part.text.length : 0),
                  0
                )),
        0
      )
  )
}
