import type { LanguageModel } from 'ai'
import type { LanguageModelV3, LanguageModelV3CallOptions } from '@ai-sdk/provider'

import { DefaultReasoningLevel } from '../../contract/constants'
import type {
  ModelAdapterConfig,
  ModelCallProviderOptions,
  PromptCacheWireOptions,
  ReasoningWireFormat,
} from '../../types/adapters'
import type { ReasoningLevel } from '../../types/model'
import {
  asWrappableLanguageModel,
  isUnsupportedStructuredFormat,
  structuredFormatAsText,
} from '../../utils/wire/language-models'
import {
  createReasoningProviderOptions,
  isReasoningFormatRejection,
} from '../../utils/wire/reasoning'

import { PromptCacheLanguageModel } from './PromptCacheLanguageModel'
import type { ReasoningFallbackApi } from './ReasoningFallback'
import { ReasoningLanguageModel } from './ReasoningLanguageModel'

/**
 * 给语言模型套包装层的那一处。
 *
 * 两层包装（自动缓存字段的出线翻译、这一轮 reasoning 参数的合并）都必须落在每一次
 * `doGenerate` / `doStream` 的必经之路上，所以是包一层而不是在装配处改选项。
 * 谁能被包只判一次：字符串模型与非 v3 模型原样返回，各家适配器不再各自复制这道判断。
 * 实例是 `languageModelWrappers`。
 */
export interface LanguageModelWrappersApi {
  /** 网关明确拒绝 JSON 输出字段时，保留合同并改用文本传输。 */
  withStructuredFormatFallback(model: LanguageModel): LanguageModel
  /**
   * 套上自动缓存字段的出线翻译层，默认按 SDK 暴露的协议选字段，适配器也可声明线路策略。
   */
  withPromptCache(model: LanguageModel, wire?: PromptCacheWireOptions): LanguageModel
  /**
   * 套上这一轮 reasoning 参数的合并层；这一轮不需要发 reasoning、或包不了就原样返回。型号不认这一档时
   * 由 `fallback`（适配器所在运行时的那一份）往下退档重发。
   */
  withReasoning(
    model: LanguageModel,
    formats: readonly [ReasoningWireFormat, ReasoningWireFormat?],
    modelId: string,
    level: LooseOptional<ReasoningLevel>,
    fallback: ReasoningFallbackApi,
    connection: Pick<ModelAdapterConfig, 'apiKey' | 'baseURL'>
  ): LanguageModel
}

export class LanguageModelWrappers implements LanguageModelWrappersApi {
  public withStructuredFormatFallback(model: LanguageModel): LanguageModel {
    const sdk = asWrappableLanguageModel(model)
    if (!sdk) return model
    let textOnly = false
    const dispatch = async <T>(
      input: LanguageModelV3CallOptions,
      invoke: (options: LanguageModelV3CallOptions) => PromiseLike<T>
    ): Promise<T> => {
      if (textOnly || input.responseFormat?.type !== 'json')
        return invoke(textOnly ? structuredFormatAsText(input) : input)
      try {
        return await invoke(input)
      } catch (error) {
        if (!isUnsupportedStructuredFormat(error)) throw error
        input.abortSignal?.throwIfAborted()
        textOnly = true
        return invoke(structuredFormatAsText(input))
      }
    }
    return {
      specificationVersion: 'v3',
      get provider() {
        return sdk.provider
      },
      get modelId() {
        return sdk.modelId
      },
      get supportedUrls() {
        return sdk.supportedUrls
      },
      doGenerate: (input) => dispatch(input, (options) => sdk.doGenerate(options)),
      doStream: (input) => dispatch(input, (options) => sdk.doStream(options)),
    } satisfies LanguageModelV3
  }

  public withPromptCache(model: LanguageModel, wire?: PromptCacheWireOptions): LanguageModel {
    const wrappable = asWrappableLanguageModel(model)
    if (!wrappable) return model

    return new PromptCacheLanguageModel(
      wrappable,
      wire ?? {
        sessionKey: wrappable.provider.endsWith('.responses'),
      }
    )
  }

  public withReasoning(
    model: LanguageModel,
    formats: readonly [ReasoningWireFormat, ReasoningWireFormat?],
    modelId: string,
    level: LooseOptional<ReasoningLevel>,
    fallback: ReasoningFallbackApi,
    connection: Pick<ModelAdapterConfig, 'apiKey' | 'baseURL'>
  ): LanguageModel {
    const wrappable = asWrappableLanguageModel(model)
    if (!wrappable) return model

    let [format, nextFormat] = formats
    return new ReasoningLanguageModel(wrappable, {
      key: JSON.stringify([formats, modelId, connection.baseURL, connection.apiKey]),
      level: level ?? DefaultReasoningLevel,
      fallback,
      resolve: (current, maxOutputTokens) =>
        current
          ? (createReasoningProviderOptions(
              format,
              current,
              maxOutputTokens
            ) as Nullable<ModelCallProviderOptions>)
          : null,
      changeFormat: (error) => {
        if (!nextFormat || !isReasoningFormatRejection(error)) return false
        format = nextFormat
        nextFormat = undefined
        return true
      },
    })
  }
}

/** 整个进程共用的包装层入口：无状态。 */
export const languageModelWrappers: LanguageModelWrappersApi = new LanguageModelWrappers()
