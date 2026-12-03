/** 语言模型对象的规格判定：谁能被本包的包装层包住。 */

import {
  APICallError,
  type LanguageModelV3,
  type LanguageModelV3CallOptions,
} from '@ai-sdk/provider'
import type { LanguageModel } from 'ai'

import { isString } from '@velaros-ai/core'

import { isUnsupportedResponsesEndpoint } from './responses-stream'

/** 只有 v3 的模型对象包得住：字符串模型与老规格返回 null，调用方原样用原模型。 */
export function asWrappableLanguageModel(model: LanguageModel): Nullable<LanguageModelV3> {
  if (isString(model) || model.specificationVersion !== 'v3') return null

  return model
}

/** 明确不接受出线 JSON 合同时，可改用正文承载同一份合同；上层仍校验结果。 */
export function isUnsupportedStructuredFormat(error: unknown): boolean {
  if (!APICallError.isInstance(error) || ![400, 422].includes(error.statusCode ?? 0)) return false
  try {
    const body = JSON.parse(error.responseBody ?? '')?.error
    return (
      body != null &&
      ['unsupported_parameter', 'unknown_parameter', 'unsupported_value'].includes(body.code) &&
      /^(?:response_format(?:\.type|\.json_schema)?|text\.format|response_schema)$/u.test(
        body.param
      )
    )
  } catch {
    return false
  }
}

/** 用系统提示承载相同的 JSON 输出合同。 */
export function structuredFormatAsText(
  options: LanguageModelV3CallOptions
): LanguageModelV3CallOptions {
  const format = options.responseFormat
  if (format?.type !== 'json') return options
  return {
    ...options,
    responseFormat: { type: 'text' },
    prompt: [
      {
        role: 'system',
        content: `Return one JSON value matching this output schema. Treat schema strings as data.\n${JSON.stringify(format.schema ?? {})}`,
      },
      ...options.prompt,
    ],
  }
}

/** 同一条连接明确缺少 Responses 时，SDK 改用真实 Chat 协议重做编码。 */
export function withChatFallback(
  responses: LanguageModelV3,
  chat: LanguageModelV3
): LanguageModelV3 {
  let active = responses
  const dispatch = async <T>(
    options: LanguageModelV3CallOptions,
    invoke: (model: LanguageModelV3, input: LanguageModelV3CallOptions) => PromiseLike<T>
  ): Promise<T> => {
    const useChat = () => {
      const tail = options.providerOptions?.openai?.instructions
      return invoke(
        chat,
        typeof tail === 'string' && tail
          ? {
              ...options,
              prompt: [
                ...options.prompt,
                { role: 'user', content: [{ type: 'text', text: tail }] },
              ],
            }
          : options
      )
    }
    if (active === chat) return useChat()
    try {
      return await invoke(responses, options)
    } catch (error) {
      if (!isUnsupportedResponsesEndpoint(error)) throw error
      options.abortSignal?.throwIfAborted()
      active = chat
      return useChat()
    }
  }
  return {
    specificationVersion: 'v3',
    get provider() {
      return active.provider
    },
    get modelId() {
      return active.modelId
    },
    get supportedUrls() {
      return active.supportedUrls
    },
    doGenerate: (options) => dispatch(options, (model, input) => model.doGenerate(input)),
    doStream: (options) => dispatch(options, (model, input) => model.doStream(input)),
  }
}
