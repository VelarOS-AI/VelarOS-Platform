import { createOpenAI } from '@ai-sdk/openai'
import type { LanguageModelV3 } from '@ai-sdk/provider'

import { isBlank } from '@velaros-ai/core'

import { DefaultReasoningLevel } from '../../contract/constants.js'

import type { ModelProviderAdapter } from '../../contract/requires'
import type {
  EmbeddingRequest,
  LanguageModelFactory,
  ModelAdapterConfig,
} from '../../types/adapters'
import type { ChatProviderId } from '../../types/model'
import { isOpenRouterCompatibleProvider } from '../../utils/catalog/model-selection'
import { withOptionalWireField } from '../../utils/wire/fetch-shims'
import { withChatFallback } from '../../utils/wire/language-models'
import { createOpenRouterFetch, normalizeOpenRouterRouting } from '../../utils/wire/openrouter'
import { createResponsesFetch } from '../../utils/wire/responses-stream.js'
import type { ModelProviderCollectionApi } from '../providers/ModelProviderCollection'

import { languageModelWrappers } from './LanguageModelWrappers'
import { ModelAdapter } from './ModelAdapter'
import { PromptCacheLanguageModel } from './PromptCacheLanguageModel'

/**
 * OpenAI / OpenRouter 模型适配器。
 *
 * 普通 OpenAI 直接创建 openai(modelId)；OpenRouter 需要额外在 fetch 中注入
 * auto-router 插件和 provider 偏好，因此单独做 routing 归一化。
 * OpenAI 使用 `prompt_cache_key` 辅助自动缓存路由；OpenRouter 在 fetch 层转换成 `session_id`。
 */
class OpenAIModelAdapter extends ModelAdapter implements ModelProviderAdapter {
  constructor(providerIds: readonly ChatProviderId[], providers: ModelProviderCollectionApi) {
    super(providerIds, providers)
  }

  /** 创建 AI SDK LanguageModel 工厂。 */
  public createLanguageModelFactory(
    config: ModelAdapterConfig,
    fetch?: typeof globalThis.fetch
  ): LanguageModelFactory {
    const apiKey = this.requireApiKey(config)
    const baseURL = this.resolveBaseURL(config)

    // 同一方舟端点可通过 Responses 或 Chat 接入。短决策不让推理占用结构化输出空间。
    const direct =
      config.purpose === 'decision' &&
      baseURL === this.resolveBaseURL({ provider: 'volcengine', baseURL: '' })
    const level = config.reasoningLevel ?? DefaultReasoningLevel
    return (modelId, options) => {
      if (!isOpenRouterCompatibleProvider(config.provider)) {
        const openai = createOpenAI({
          apiKey,
          baseURL,
          fetch: createResponsesFetch(
            withOptionalWireField(
              'prompt_cache_key',
              direct
                ? this.reasoningFallback.chatFetch({ format: 'disabled', level, fetch })
                : fetch
            )
          ),
        })

        const responses = languageModelWrappers.withPromptCache(
          direct
            ? openai(modelId)
            : languageModelWrappers.withReasoning(
                openai(modelId),
                ['responses-effort'],
                modelId,
                config.reasoningLevel,
                this.reasoningFallback,
                { apiKey, baseURL }
              ),
          {
            sessionKey: true,
          }
        )
        if (typeof responses === 'string') return responses
        const chat = new PromptCacheLanguageModel(
          createOpenAI({
            apiKey,
            baseURL,
            fetch: this.reasoningFallback.chatFetch({
              format: direct ? 'disabled' : 'effort',
              level,
              fetch,
            }),
          }).chat(modelId),
          { sessionKey: false }
        )
        return withChatFallback(responses as LanguageModelV3, chat)
      }

      const routing = normalizeOpenRouterRouting(modelId, options, config)
      const openrouter = createOpenAI({
        apiKey,
        baseURL,
        name: config.provider,
        fetch: createOpenRouterFetch(routing, fetch),
      })

      return languageModelWrappers.withPromptCache(openrouter.chat(routing.model), {
        sessionKey: true,
      })
    }
  }

  /** OpenAI/OpenRouter embedding 请求。 */
  public createEmbeddingRequest(
    config: ModelAdapterConfig,
    model: string,
    texts: string[]
  ): EmbeddingRequest {
    const apiKey = this.requireApiKey(config)
    return {
      url: `${this.resolveBaseURL(config)}/embeddings`,
      headers: isBlank(apiKey) ? {} : { Authorization: `Bearer ${apiKey}` },
      body: {
        model,
        input: texts,
      },
    }
  }
}

export { OpenAIModelAdapter }
