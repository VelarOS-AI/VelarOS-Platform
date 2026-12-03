/**
 * @test-meta
 * title: 思考力度的默认档与各家请求字节
 * summary: 模型运行时 · 宿主不给思考力度时按 medium 发，给了就按力度发；解析链路与包装层同一口径。
 * area: package
 */
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3GenerateResult,
} from '@ai-sdk/provider'
import { describe, expect, test } from 'bun:test'

import { languageModelWrappers } from '../src/impl/adapters/LanguageModelWrappers'
import { ReasoningFallback } from '../src/impl/adapters/ReasoningFallback'
import type { ChatProviderId } from '../src/index'
import { createModelRuntimeComposition } from '../src/index'
import { createReasoningProviderOptions } from '../src/utils/wire/reasoning'

const AnthropicModelId = 'claude-sonnet-4-6'
const OpenAiModelId = 'gpt-5.5'
const OpenRouterModelId = 'anthropic/claude-sonnet-4.6'

const RuntimeContext = {
  providerRuntimeConfigs: [
    {
      provider: 'anthropic',
      enabled: true,
      apiKey: 'sk-test',
      baseURL: '',
      defaultModel: AnthropicModelId,
    },
    {
      provider: 'openai',
      enabled: true,
      apiKey: 'sk-test',
      baseURL: '',
      defaultModel: OpenAiModelId,
    },
  ],
  openRouter: { useFreeModelsForDebug: false },
}

const ChatCallOptions: LanguageModelV3CallOptions = {
  prompt: [
    {
      role: 'user',
      content: [{ type: 'text', text: 'hello' }],
    },
  ],
}

/** 只记录调用参数的语言模型替身：用来看清楚包装层最终合并出什么 providerOptions。 */
function createRecordingLanguageModel(): {
  model: LanguageModelV3
  calls: Array<LanguageModelV3CallOptions['providerOptions']>
} {
  const calls: Array<LanguageModelV3CallOptions['providerOptions']> = []
  const model: LanguageModelV3 = {
    specificationVersion: 'v3',
    provider: 'test',
    modelId: 'test',
    supportedUrls: {},
    doGenerate: (options) => {
      calls.push(options.providerOptions)
      return Promise.resolve({
        content: [],
        finishReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: [],
      } as unknown as LanguageModelV3GenerateResult)
    },
    doStream: () => {
      throw new Error('未使用')
    },
  }

  return { model, calls }
}

async function resolveProviderWire(
  provider: ChatProviderId,
  model: string,
  reasoningLevel?: string
): Promise<unknown> {
  let wire: unknown
  const composition = createModelRuntimeComposition({
    fetch: async (_url, init) => {
      wire = JSON.parse(String(init?.body))
      return Response.json(
        { type: 'error', error: { type: 'invalid_request_error', message: 'fixture stop' } },
        { status: 400 }
      )
    },
    environment: {},
    providerScripts: { configPaths: [] },
    providerCatalog: { fetch: async () => Response.json({ data: [] }) },
  })
  const resolved = await composition.agentModelRuntime.resolveRoleRuntime(
    { provider, model, apiKey: 'sk-test', baseURL: '', reasoningLevel },
    RuntimeContext
  )

  const languageModel = resolved.provider(model) as LanguageModelV3
  await expect(languageModel.doGenerate(ChatCallOptions)).rejects.toThrow('fixture stop')
  return wire
}

describe('思考力度的默认档', () => {
  test('没给力度时按 medium 发，与输入框的默认档一致', () => {
    expect(createReasoningProviderOptions('responses-effort')).toEqual({
      openai: { reasoningEffort: 'medium', reasoningSummary: 'auto', forceReasoning: true },
    })
    expect(createReasoningProviderOptions('messages-adaptive')).toEqual(
      createReasoningProviderOptions('messages-adaptive', 'medium')
    )
    expect(createReasoningProviderOptions('content-budget')).toEqual(
      createReasoningProviderOptions('content-budget', 'medium')
    )
  })

  test('适配器包装层把这一档的参数合进本次调用', async () => {
    const { model, calls } = createRecordingLanguageModel()
    const wrapped = languageModelWrappers.withReasoning(
      model,
      ['messages-adaptive'],
      AnthropicModelId,
      'low',
      new ReasoningFallback(),
      { apiKey: 'fixture', baseURL: 'https://fixture.invalid' }
    )
    await (wrapped as LanguageModelV3).doGenerate(ChatCallOptions)

    expect(calls).toEqual([
      {
        anthropic: {
          sendReasoning: true,
          thinking: { type: 'adaptive', display: 'summarized' },
          effort: 'low',
        },
      },
    ])
  })

  test('正式适配器把未配置的档位转成 medium', async () => {
    expect(await resolveProviderWire('anthropic', AnthropicModelId)).toMatchObject({
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: { effort: 'medium' },
    })
    expect(await resolveProviderWire('openai', OpenAiModelId)).toMatchObject({
      reasoning: { effort: 'medium', summary: 'auto' },
    })
  })

  test('OpenRouter 没给力度按 medium，给了按力度发 effort', async () => {
    const composition = createModelRuntimeComposition({
      environment: {},
      providerScripts: { configPaths: [] },
    })
    const bodies: Array<Record<string, unknown>> = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: unknown, init: { body?: unknown }) => {
      void input
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 0,
          model: OpenRouterModelId,
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as typeof fetch

    try {
      const unset = composition.agentModelRuntime.createAgentProvider({
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseURL: '',
      })
      await unset(OpenRouterModelId).doGenerate(ChatCallOptions)

      const high = composition.agentModelRuntime.createAgentProvider({
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseURL: '',
        reasoningLevel: 'high',
      })
      await high(OpenRouterModelId).doGenerate(ChatCallOptions)
    } finally {
      globalThis.fetch = originalFetch
    }

    expect(bodies.map((body) => body.reasoning)).toEqual([{ effort: 'medium' }, { effort: 'high' }])
  })
})
