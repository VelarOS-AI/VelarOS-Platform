import { createAnthropic } from '@ai-sdk/anthropic'

import type { ModelProviderAdapter } from '../../contract/requires'
import type { LanguageModelFactory, ModelAdapterConfig } from '../../types/adapters'
import type { ChatProviderId } from '../../types/model'
import { withOptionalWireField } from '../../utils/wire/fetch-shims'
import type { ModelProviderCollectionApi } from '../providers/ModelProviderCollection'

import { languageModelWrappers } from './LanguageModelWrappers'
import { ModelAdapter } from './ModelAdapter'

/** Anthropic provider 适配器。 */
class AnthropicModelAdapter extends ModelAdapter implements ModelProviderAdapter {
  constructor(providerIds: readonly ChatProviderId[], providers: ModelProviderCollectionApi) {
    super(providerIds, providers)
  }

  /** 创建 Anthropic AI SDK LanguageModel 工厂。 */
  public createLanguageModelFactory(
    config: ModelAdapterConfig,
    fetch?: typeof globalThis.fetch
  ): LanguageModelFactory {
    const apiKey = this.requireApiKey(config)
    const baseURL = this.resolveBaseURL(config)
    const anthropic = createAnthropic({
      apiKey,
      baseURL,
      fetch: withOptionalWireField('cache_control', fetch),
    })

    return (modelId) =>
      languageModelWrappers.withPromptCache(
        languageModelWrappers.withReasoning(
          anthropic(modelId),
          ['messages-adaptive', 'messages-budget'],
          modelId,
          config.reasoningLevel,
          this.reasoningFallback,
          { apiKey, baseURL }
        ),
        {
          sessionKey: false,
          automaticCache: true,
        }
      )
  }
}

export { AnthropicModelAdapter }
