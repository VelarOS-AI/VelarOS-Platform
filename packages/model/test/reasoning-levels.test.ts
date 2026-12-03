/**
 * @test-meta
 * title: 五档思考力度的请求字节
 * summary: 模型运行时 · 按数字预算发的型号五档逐档递增；发 effort 的型号按型号退到它支持的最高档。
 * area: package
 */
import {
  APICallError,
  type LanguageModelV3,
  type LanguageModelV3CallOptions,
  type LanguageModelV3GenerateResult,
} from '@ai-sdk/provider'
import { describe, expect, test } from 'bun:test'

import type { ReasoningLevel } from '../src/contracts'
import { languageModelWrappers } from '../src/impl/adapters/LanguageModelWrappers'
import { ReasoningFallback } from '../src/impl/adapters/ReasoningFallback'
import {
  createReasoningProviderOptions,
  fitReasoningLevel,
  mergeOpenRouterReasoning,
} from '../src/utils/wire/reasoning'

/** 非自适应思考的 Claude：走 `thinking.budgetTokens`，是数字预算。 */
const AnthropicBudgetModelId = 'claude-sonnet-4-5'
/** 自适应思考那一代的 Claude：只有 effort 枚举，没有数字预算。 */
const AnthropicAdaptiveModelId = 'claude-sonnet-4-6'

const ChatCallOptions: LanguageModelV3CallOptions = {
  prompt: [
    {
      role: 'user',
      content: [{ type: 'text', text: 'hello' }],
    },
  ],
}

/** 取 Anthropic 这一轮发出去的 `thinking.budgetTokens`。 */
function anthropicBudget(level: ReasoningLevel, maxOutputTokens?: number): unknown {
  const options = createReasoningProviderOptions('messages-budget', level, maxOutputTokens) as {
    anthropic: { thinking: { budgetTokens: number } }
  }

  return options.anthropic.thinking.budgetTokens
}

/** 取 Google 这一轮发出去的 `thinkingConfig.thinkingBudget`。 */
function googleBudget(level: ReasoningLevel, maxOutputTokens?: number): unknown {
  const options = createReasoningProviderOptions('content-budget', level, maxOutputTokens) as {
    google: { thinkingConfig: { thinkingBudget: number } }
  }

  return options.google.thinkingConfig.thinkingBudget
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

describe('五档思考力度', () => {
  test('数字预算：五档逐档递增，拿不到输出上限时走各档常量', () => {
    const levels: ReasoningLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']
    expect(levels.map((level) => anthropicBudget(level))).toEqual([
      2048, 4096, 8192, 16_000, 24_000,
    ])
    expect(levels.map((level) => googleBudget(level))).toEqual([2048, 4096, 8192, 16_000, 24_000])
  })

  test('拿得到本次输出上限时按比例换算，并且始终严格小于输出上限', () => {
    expect(anthropicBudget('high', 24_000)).toBe(12_000)
    expect(anthropicBudget('xhigh', 24_000)).toBe(14_400)
    expect(anthropicBudget('max', 24_000)).toBe(18_000)
    expect(googleBudget('xhigh', 24_000)).toBe(14_400)

    // 输出上限很小的时候也不会发出一个 ≥ 上限的预算（Anthropic 的 budget_tokens < max_tokens）。
    expect(anthropicBudget('max', 4096) as number).toBeLessThan(4096)
    expect(anthropicBudget('xhigh', 4096)).toBe(2457)
    expect(anthropicBudget('xhigh', 4096)).toBeGreaterThan(anthropicBudget('high', 4096) as number)
  })

  test('effort 按连接声明的上限退档', () => {
    expect(fitReasoningLevel('max', 'xhigh')).toBe('xhigh')
    expect(fitReasoningLevel('max', 'max')).toBe('max')
    expect(fitReasoningLevel('xhigh', 'high')).toBe('high')
    expect(fitReasoningLevel('low', 'high')).toBe('low')
    expect(createReasoningProviderOptions('responses-effort', 'max')).toEqual({
      openai: { reasoningEffort: 'max', reasoningSummary: 'auto', forceReasoning: true },
    })
    expect(createReasoningProviderOptions('messages-adaptive', 'max')).toEqual({
      anthropic: {
        sendReasoning: true,
        thinking: { type: 'adaptive', display: 'summarized' },
        effort: 'max',
      },
    })
  })

  test('包装层用本轮真实的 maxOutputTokens 重算预算', async () => {
    const { model, calls } = createRecordingLanguageModel()
    const wrapped = languageModelWrappers.withReasoning(
      model,
      ['messages-budget'],
      AnthropicBudgetModelId,
      'xhigh',
      new ReasoningFallback(),
      { apiKey: 'fixture', baseURL: 'https://fixture.invalid' }
    )

    await (wrapped as LanguageModelV3).doGenerate(ChatCallOptions)
    await (wrapped as LanguageModelV3).doGenerate({ ...ChatCallOptions, maxOutputTokens: 24_000 })

    expect(calls).toEqual([
      {
        anthropic: {
          sendReasoning: true,
          thinking: { type: 'enabled', budgetTokens: 16_000 },
        },
      },
      {
        anthropic: {
          sendReasoning: true,
          thinking: { type: 'enabled', budgetTokens: 14_400 },
        },
      },
    ])
  })

  test('型号不认这一档时往下退档重发，同一个型号之后直接从能用的那一档发', async () => {
    const efforts: unknown[] = []
    const model: LanguageModelV3 = {
      specificationVersion: 'v3',
      provider: 'test',
      modelId: 'test',
      supportedUrls: {},
      doGenerate: async (options) => {
        const effort = (options.providerOptions?.anthropic as { effort?: string } | undefined)
          ?.effort
        efforts.push(effort)
        if (effort === 'max' || effort === 'xhigh')
          throw new APICallError({
            message: `effort: '${effort}' is not supported by this model`,
            url: 'https://api.anthropic.test/v1/messages',
            requestBodyValues: {},
            statusCode: 400,
          })
        return {
          content: [],
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          warnings: [],
        } as unknown as LanguageModelV3GenerateResult
      },
      doStream: () => {
        throw new Error('未使用')
      },
    }
    const wrapped = languageModelWrappers.withReasoning(
      model,
      ['messages-adaptive'],
      AnthropicAdaptiveModelId,
      'max',
      new ReasoningFallback(),
      { apiKey: 'fixture', baseURL: 'https://fixture.invalid' }
    ) as LanguageModelV3

    await wrapped.doGenerate(ChatCallOptions)
    await wrapped.doGenerate(ChatCallOptions)
    expect(efforts).toEqual(['max', 'xhigh', 'high', 'high'])
  })

  test('路由层只发 effort，按协议退档；调用方写死的字段原样保留', () => {
    expect(mergeOpenRouterReasoning({}, 'max', 'xhigh')).toEqual({ effort: 'xhigh' })
    expect(mergeOpenRouterReasoning({}, 'xhigh', 'high')).toEqual({ effort: 'high' })
    expect(mergeOpenRouterReasoning({}, 'medium', 'max')).toEqual({
      effort: 'medium',
    })
    expect(mergeOpenRouterReasoning({ max_tokens: 4096 }, 'max', 'xhigh')).toEqual({
      max_tokens: 4096,
    })
    expect(mergeOpenRouterReasoning({ effort: 'low' }, 'max', 'xhigh')).toEqual({
      effort: 'low',
    })
  })
})

test('INV-14 a late concurrent rejection cannot raise an already learned lower ceiling', async () => {
  const fallback = new ReasoningFallback()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const rejection = new APICallError({
    message: 'reasoning parameter is unsupported',
    url: 'https://fixture.invalid',
    requestBodyValues: {},
    statusCode: 400,
  })
  const older = fallback.run('connection', 'high', async (level) => {
    if (level === 'high') {
      entered.resolve()
      await release.promise
      throw rejection
    }
    return level
  })
  await entered.promise
  expect(
    await fallback.run('connection', 'high', async (level) => {
      if (level) throw rejection
      return level
    })
  ).toBeNull()
  release.resolve()
  expect(await older).toBeNull()
  expect(await fallback.run('connection', 'high', async (level) => level)).toBeNull()
})
