import type { LanguageModel, ModelMessage } from 'ai'

import { isString } from '@velaros-ai/core'
import { modelRequestEncoder } from '@velaros-ai/kernel'

import type { ModelInputEstimate, ModelTurnRequest } from '../types/driver.js'
import type { ModelTextEncoding } from '../types/requests.js'

import { ModelTuning } from './tuning.js'

/**
 * 计量实际发送内容：默认文本取 UTF-8 字节数，也可由驱动提供校准后的文本计数；
 * 图片与不透明状态独立预留，真实用量继续取供应商回报。
 */
export function estimateRequestInput(
  request: ModelTurnRequest,
  restored?: { messages: readonly ModelMessage[]; opaqueTokens: number; currentFrom?: number },
  textCounter?: (text: string, bytes: number) => number
): ModelInputEstimate {
  const format = modelRequestEncoder.response(request)
  const layout = restored ? undefined : modelRequestEncoder.layout(request)
  const sent = restored?.messages ?? layout!.messages
  // 本轮稳定帧、动态往返、观察正文和协议都属于当前输入；原生工具展开后使用恢复器的真实坐标。
  const currentFrom = restored
    ? (restored.currentFrom ?? sent.length - 1)
    : layout!.retainablePrefixLength - 1
  const opaqueTokens = restored?.opaqueTokens ?? 0
  const systemKey = '{"system":'
  const messagesKey = ',"messages":['
  const formatKey = ',"responseFormat":'
  const system = JSON.stringify(request.instructions)
  const responseFormat = format.type === 'text' ? undefined : JSON.stringify(format)
  const encoder = new TextEncoder()
  const composition = {
    unit: 'utf8-bytes' as const,
    system: encoder.encode(system).byteLength,
    tools: responseFormat ? encoder.encode(responseFormat).byteLength : 0,
    assistantHistory: 0,
    userHistory: 0,
    toolResults: 0,
    current: 0,
    framing:
      systemKey.length +
      messagesKey.length +
      ']}'.length +
      Math.max(0, sent.length - 1) +
      (responseFormat ? formatKey.length : 0),
    total: 0,
  }
  const encodedMessages: string[] = []
  let count = 0
  for (const [index, message] of sent.entries()) {
    // 图片仅保留类型，密文容量单独计量；每条消息只序列化和扫描一次。
    const encoded = JSON.stringify(
      isString(message.content)
        ? message
        : {
            ...message,
            content: message.content.map((part) => {
              if (part.type === 'image') {
                count++
                return { type: 'image', mediaType: part.mediaType }
              }
              return part.type === 'reasoning' ? { type: part.type, text: part.text } : part
            }),
          }
    )
    if (textCounter) encodedMessages.push(encoded)
    const key =
      index >= currentFrom
        ? 'current'
        : message.role === 'assistant'
          ? 'assistantHistory'
          : message.role === 'tool'
            ? 'toolResults'
            : 'userHistory'
    composition[key] += encoder.encode(encoded).byteLength
  }
  composition.total =
    composition.framing +
    composition.system +
    composition.tools +
    composition.assistantHistory +
    composition.userHistory +
    composition.toolResults +
    composition.current
  // 仅已知编码的线路需要完整估算文本，字节估算直接使用各分项之和。
  const textTokens = textCounter
    ? textCounter(
        `${systemKey}${system}${messagesKey}${encodedMessages.join(',')}]${responseFormat ? formatKey + responseFormat : ''}}`,
        composition.total
      )
    : composition.total
  const images = { count, tokens: count * ModelTuning.estimate.imageTokens }
  const estimate: ModelInputEstimate = {
    composition,
    tokens: textTokens + images.tokens + opaqueTokens,
    precision: 'estimate',
    basis: `文本按实际发送内容的 UTF-8 字节保守估算，图片每张按 ${ModelTuning.estimate.imageTokens} token 计；协议误差使用 Agent 的独立余量，非精确 token 计数${opaqueTokens ? '；加密推理状态按原响应的推理用量独立预留，不按密文字符计数' : ''}`,
    images,
  }
  if (opaqueTokens) Object.assign(estimate, { opaqueTokens })
  return estimate
}

/** 路由与型号均已知才用公开编码映射；私有别名与其他供应商继续使用字节估算。 */
export function modelTextEncoding(model: LanguageModel): Optional<ModelTextEncoding> {
  if (isString(model) || !['openai.responses', 'openai.chat'].includes(model.provider))
    return undefined
  const name = model.modelId
  // 映射依据 OpenAI tiktoken/model.py；前缀覆盖该系列的带日期版本。
  if (
    /^(?:gpt-5|gpt-4\.1(?:-|$)|gpt-4\.5-|(?:chat)?gpt-4o(?:-|$)|o1(?:-|$)|o3(?:-|$)|o4-mini(?:-|$))/u.test(
      name
    )
  )
    return 'o200k_base'
  if (/^(?:gpt-4(?:-|$)|gpt-3\.5(?:$|-turbo(?:-|$))|gpt-35-turbo(?:-|$))/u.test(name))
    return 'cl100k_base'
  return undefined
}
