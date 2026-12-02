import { createOpenAI } from '@ai-sdk/openai'

import { isBlank, optionalWhen } from '@velaros-ai/core'

import type { ModelProviderAdapter } from '../../contract/requires'
import type {
  EmbeddingRequest,
  LanguageModelFactory,
  ModelAdapterConfig,
} from '../../types/adapters'
import type { ChatProviderId } from '../../types/model'
import {
  isOfficialOpenAiEndpoint,
  isOpenRouterCompatibleProvider,
} from '../../utils/catalog/model-selection'
import { createOpenRouterFetch, normalizeOpenRouterRouting } from '../../utils/wire/openrouter'
import { createResponsesFetch } from '../../utils/wire/responses-stream.js'
import type { ModelProviderCollectionApi } from '../providers/ModelProviderCollection'

import { languageModelWrappers } from './LanguageModelWrappers'
import { ModelAdapter } from './ModelAdapter'

/**
 * OpenAI / OpenRouter 模型适配器。
 *
 * 普通 OpenAI 直接创建 openai(modelId)；OpenRouter 需要额外在 fetch 中注入
 * auto-router 插件和 provider 偏好，因此单独做 routing 归一化。
 * 两条线路都认会话缓存键 `prompt_cache_key`。新款 OpenAI 型号用它分隔缓存计量，
 * 更早型号还可用它辅助路由，OpenRouter 用它做会话粘性路由。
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

    return (modelId, options) => {
      if (!isOpenRouterCompatibleProvider(config.provider)) {
        const openai = createOpenAI({
          apiKey,
          baseURL,
          fetch: createResponsesFetch(fetch),
        })

        return languageModelWrappers.withPromptCache(
          languageModelWrappers.withReasoning(
            openai(modelId),
            config.provider,
            modelId,
            config.reasoningLevel,
            this.reasoningFallback,
            { apiKey, baseURL }
          ),
          {
            sessionKey: true,
            // 官方端点按已知系列默认启用；兼容端点的同名模型由宿主显式声明能力。
            // https://developers.openai.com/api/docs/guides/prompt-caching
            openaiBreakpoints:
              config.openaiExplicitCacheBreakpoints ??
              optionalWhen(
                isOfficialOpenAiEndpoint(baseURL) &&
                  (/^gpt-5\.6(?:-(?:sol|terra|luna))?(?:-\d{4}-\d{2}-\d{2})?$/i.test(modelId) ||
                    /^gpt-6-sol(?:$|-)/i.test(modelId) ||
                    /^gpt-6-astra(?:-\d{4}-\d{2}-\d{2})?$/i.test(modelId) ||
                    /^gpt-6\.2-(?:sol|astra)(?:-\d{4}-\d{2}-\d{2})?$/i.test(modelId)),
                true
              ),
          }
        )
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
