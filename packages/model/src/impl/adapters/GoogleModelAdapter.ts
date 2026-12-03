import { createGoogleGenerativeAI } from '@ai-sdk/google'

import type { ModelProviderAdapter } from '../../contract/requires'
import type { LanguageModelFactory, ModelAdapterConfig } from '../../types/adapters'
import type { ChatProviderId } from '../../types/model'
import type { ModelProviderCollectionApi } from '../providers/ModelProviderCollection'

import { languageModelWrappers } from './LanguageModelWrappers'
import { ModelAdapter } from './ModelAdapter'

/** Google Generative AI provider 适配器。 */
class GoogleModelAdapter extends ModelAdapter implements ModelProviderAdapter {
  constructor(providerIds: readonly ChatProviderId[], providers: ModelProviderCollectionApi) {
    super(providerIds, providers)
  }

  /** 创建 Google AI SDK LanguageModel 工厂。 */
  public createLanguageModelFactory(
    config: ModelAdapterConfig,
    fetch?: typeof globalThis.fetch
  ): LanguageModelFactory {
    const apiKey = this.requireApiKey(config)
    const baseURL = this.resolveBaseURL(config)
    const google = createGoogleGenerativeAI({
      apiKey,
      baseURL,
      fetch,
    })

    return (modelId) =>
      languageModelWrappers.withPromptCache(
        languageModelWrappers.withReasoning(
          google(modelId),
          ['content-budget', 'content-level'],
          modelId,
          config.reasoningLevel,
          this.reasoningFallback,
          { apiKey, baseURL }
        )
      )
  }
}

export { GoogleModelAdapter }
