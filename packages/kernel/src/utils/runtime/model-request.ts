import { isUndefined } from '@velaros-ai/core'
import { isArray, isEmpty, isPlainObject, isString } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'

import { ModelImageLimits, UserImageLimits } from '../../contract/constants.js'
import type {
  ModelContextStatus,
  ModelContinuation,
  ModelHistoryMessage,
  ModelImage,
  ModelRequestLayout,
  ModelToolCall,
  ModelToolExchange,
  ModelToolResult,
  ModelTurnRequest,
  ModelUserMessage,
} from '../../types/model.js'

import { immutableOperationJson } from './operation-schema.js'
import { prompt } from './prompts.generated.js'

/** 自动历史管理的容量指标留在宿主；模型只承担当前工作集与执行停滞的处理。 */
function contextStatusView(status: ModelContextStatus, promptLanguage?: 'en' | 'zh') {
  return status.automaticHistory
    ? {
        mode: status.mode,
        phase: status.phase,
        history: prompt(promptLanguage, 'kernel.material.archive'),
        overload: status.overload,
        stall: status.stall,
      }
    : status
}

/** 调用和回执作为一组保存，不能在截断或恢复时变成孤立工具消息。 */
export function driverModelToolExchange(value: unknown): ModelToolExchange {
  if (
    !isPlainObject(value) ||
    !isString(value.text) ||
    !isArray(value.calls) ||
    !isArray(value.results) ||
    isEmpty(value.calls) ||
    value.calls.length > 32 ||
    value.calls.length !== value.results.length ||
    JSON.stringify(value).length > 2_000_000
  )
    throw new AppError('VALIDATION', '模型工具往返无效或超出容量')
  const ids = new Set<string>()
  const calls: ModelToolCall[] = []
  const results: ModelToolResult[] = []
  for (const [index, call] of value.calls.entries()) {
    const result = value.results[index]
    if (
      !isPlainObject(call) ||
      !isString(call.id) ||
      !call.id ||
      call.id.length > 256 ||
      ids.has(call.id) ||
      !isString(call.name) ||
      !/^[a-zA-Z0-9_-]{1,64}$/u.test(call.name) ||
      !Object.hasOwn(call, 'input') ||
      !isPlainObject(result) ||
      result.id !== call.id ||
      result.name !== call.name ||
      !Object.hasOwn(result, 'output')
    )
      throw new AppError('VALIDATION', '模型工具调用与结果未逐一配对')
    ids.add(call.id)
    calls.push({ id: call.id, name: call.name, input: call.input })
    results.push({ id: call.id, name: call.name, output: result.output })
  }
  return immutableOperationJson({ text: value.text, calls, results })
}

/** 封套有界且可持久化；供应商数据仅由对应驱动解释。 */
export function driverModelContinuation(value: unknown): ModelContinuation {
  if (
    !isPlainObject(value) ||
    !isString(value.model) ||
    !value.model ||
    value.model.length > 4096 ||
    !isString(value.format) ||
    !value.format ||
    value.format.length > 128 ||
    !isString(value.data) ||
    !value.data ||
    value.data.length > 2_000_000 ||
    !Number.isSafeInteger(value.tokens) ||
    (value.tokens as number) < 0
  )
    throw new AppError('VALIDATION', '模型延续状态封套无效')
  return Object.freeze({
    model: value.model,
    format: value.format,
    data: value.data,
    tokens: value.tokens as number,
  })
}

/** 来源标签与全文长度一起发送，摘录不会伪装成完整原文或系统规则。 */
export function driverModelPrompt(request: ModelTurnRequest): string {
  if (!isUndefined(request.compiledPrompt)) return request.compiledPrompt
  return prompt(
    request.promptLanguage,
    'kernel.material.materials',
    JSON.stringify(request.materials)
  )
}

/** 附件在能力边界与发送边界使用同一数据及容量规则。 */
export function validateModelImages(images: readonly ModelImage[]): void {
  validateImageBatch(images, ModelImageLimits)
}

/** 用户附件的归档总量与一次模型请求的交付总量独立。 */
export function validateUserImages(images: readonly ModelImage[]): void {
  validateImageBatch(images, UserImageLimits)
}

/** 两条边界共用单图格式与字节校验。 */
function validateImageBatch(
  images: readonly ModelImage[],
  limits: { readonly count: number; readonly totalBytes: number; readonly imageBytes: number }
): void {
  if (
    images.length > limits.count ||
    images.reduce((bytes, image) => bytes + (isString(image?.data) ? image.data.length : 0), 0) >
      limits.totalBytes
  )
    throw new AppError('LIMIT', '图像附件超过单次容量')
  for (const image of images)
    if (
      !image ||
      image.type !== 'image-data' ||
      (!isUndefined(image.origin) && !['user', 'capability'].includes(image.origin)) ||
      !/^image\/(png|jpeg|webp|gif)$/u.test(image.mediaType) ||
      !isString(image.label) ||
      image.label.length > 4000 ||
      !isString(image.data) ||
      isEmpty(image.data) ||
      image.data.length > limits.imageBytes ||
      image.data.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/u.test(image.data)
    )
      throw new AppError('VALIDATION', '图像附件格式或容量无效')
}
/** 图片作为图像块发送，标签仍是普通材料，不能变成指令。 */
export function driverModelLayout(request: ModelTurnRequest): ModelRequestLayout {
  const images = request.images ?? []
  validateModelImages(images)
  const history = structuredClone(request.history ?? [])
  const allImages = [...images]
  let pendingResults = new Map<string, ModelToolCall>()
  for (const message of history) {
    if (message.role === 'assistant') {
      pendingResults = new Map()
      if (!isString(message.content)) throw new AppError('VALIDATION', 'assistant 历史只能包含文本')
      if (!isUndefined(message.continuation)) driverModelContinuation(message.continuation)
      if (!isUndefined(message.toolExchange))
        pendingResults = new Map(
          driverModelToolExchange(message.toolExchange).calls.map((call) => [call.id, call])
        )
      continue
    }
    if (message.role !== 'user')
      throw new AppError('VALIDATION', '历史角色必须为 user 或 assistant')
    if (!isUndefined(message.toolResult)) {
      const binding = message.toolResult
      const call = isPlainObject(binding) ? pendingResults.get(binding.callId) : undefined
      if (!call || call.name !== binding.toolName || !isString(message.content))
        throw new AppError('VALIDATION', '工具结果正文必须与前一条响应的调用唯一配对')
      pendingResults.delete(call.id)
    }
    if (isString(message.content)) continue
    for (const part of message.content) {
      if (part.type === 'text') {
        if (!isString(part.text)) throw new AppError('VALIDATION', '历史文本无效')
        continue
      }
      if (part.type !== 'image' || !part.image.startsWith(`data:${part.mediaType};base64,`))
        throw new AppError('VALIDATION', '历史图像必须是已归档的直接数据')
      allImages.push({
        type: 'image-data',
        label: 'history',
        mediaType: part.mediaType,
        data: part.image.slice(part.image.indexOf(',') + 1),
      })
    }
  }
  validateModelImages(allImages)
  const separated = !isUndefined(request.dynamic) || !isUndefined(request.protocol)
  const status = request.contextStatus
    ? `\n${prompt(request.promptLanguage, 'kernel.material.status')}\n${JSON.stringify(contextStatusView(request.contextStatus, request.promptLanguage))}`
    : ''
  const body = driverModelPrompt(request) + (separated ? '' : status)
  const content: Exclude<ModelUserMessage['content'], string> = [{ type: 'text', text: body }]
  for (const image of images)
    content.push(
      {
        type: 'text',
        text: JSON.stringify({
          origin: image.origin === 'user' ? 'user-image' : 'capability-image',
          label: image.label,
        }),
      },
      {
        type: 'image',
        image: `data:${image.mediaType};base64,${image.data}`,
        mediaType: image.mediaType,
      }
    )
  const messages: ModelHistoryMessage[] = [
    ...history,
    { role: 'user', content: images.length ? content : body },
  ]
  const retainablePrefixLength = messages.length
  const dynamic = request.dynamic
  if (!isUndefined(dynamic)) {
    if (!isPlainObject(dynamic) || !isString(dynamic.id) || !dynamic.id || !isString(dynamic.text))
      throw new AppError('VALIDATION', '动态材料必须有稳定身份与文本')
    if (!isUndefined(dynamic.exchanges) && !isArray(dynamic.exchanges))
      throw new AppError('VALIDATION', '动态原生往返必须为完整数组')
    for (const item of dynamic.exchanges ?? []) {
      if (!isPlainObject(item)) throw new AppError('VALIDATION', '动态原生往返无效')
      const exchange = driverModelToolExchange(item.exchange)
      const message: ModelHistoryMessage = {
        role: 'assistant',
        content: exchange.text,
        toolExchange: exchange,
      }
      if (!isUndefined(item.continuation))
        Object.assign(message, { continuation: driverModelContinuation(item.continuation) })
      messages.push(message)
    }
    if (dynamic.text) messages.push({ role: 'user', content: dynamic.text })
  }
  if (separated && ((request.protocol ?? '') || status))
    messages.push({ role: 'user', content: `${request.protocol ?? ''}${status}` })
  return {
    messages,
    retainablePrefixLength,
    historyPositions: history.map((_, index) => index),
  }
}

/** 出线与审计共用同一布局；动态区不因是否请求位置映射而消失。 */
export function driverModelMessages(request: ModelTurnRequest): ModelHistoryMessage[] {
  return driverModelLayout(request).messages
}
