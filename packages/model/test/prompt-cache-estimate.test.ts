import { createOpenAI } from '@ai-sdk/openai'
import type { LanguageModelV3CallOptions } from '@ai-sdk/provider'
import type { ModelMessage } from 'ai'
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test'
import { expect, test } from 'bun:test'

import type { ModelInputEstimate, ModelTurnRequest } from '@velaros-ai/kernel'
import { modelRequestEncoder } from '@velaros-ai/kernel'

import { PromptCacheLanguageModel } from '../src/impl/adapters/PromptCacheLanguageModel.js'
import {
  createAiSdkModelDriver,
  createModelRuntimeComposition,
  createProviderRequestCompiler,
} from '../src/index.js'
import { estimateRequestInput } from '../src/utils/request-estimate.js'
import { ModelTuning } from '../src/utils/tuning.js'
import {
  applyPromptCacheCallOptions,
  promptCacheMessages,
  withPromptCacheKey,
} from '../src/utils/wire/prompt-cache.js'

const png = 'A'.repeat(400_000)

/** 只给出固定估算的驱动，用来检查编译器的准入。 */
function estimate(value: Partial<ModelInputEstimate> & { tokens: number }, inputTokens: number) {
  return {
    id: 'estimate',
    limits: { contextTokens: inputTokens + 1_000, inputTokens, outputTokens: 1_000 },
    estimate: async (): Promise<ModelInputEstimate> => ({
      precision: 'estimate',
      basis: 'test',
      ...value,
    }),
    stream() {
      throw Error('must not send')
    },
  }
}

const base: ModelTurnRequest = {
  instructions: 'Static runtime instructions.',
  materials: [{ ref: 'view-1', origin: 'runtime-view', text: 'current view', totalChars: 12 }],
  response: { type: 'text' },
  mode: 'work',
  outputTokens: 100,
}

test.each(['responses', 'chat'] as const)(
  'native %s automatic caching preserves tool output bytes',
  async (protocol) => {
    const bodies: any[] = []
    const provider = createOpenAI({
      apiKey: 'offline',
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return Response.json({ error: { message: 'fixture stop' } }, { status: 400 })
      },
    })
    const model = provider[protocol]('fixture')
    const cached = new PromptCacheLanguageModel(model, {
      sessionKey: true,
    })
    for (const output of [
      { type: 'text' as const, value: '真实结果\nwith "quotes"' },
      { type: 'json' as const, value: { answer: 42, text: '结果' } },
    ]) {
      const options: LanguageModelV3CallOptions = {
        providerOptions: { velaros: { promptCacheKey: 'stable-session' } },
        prompt: [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool-call',
                toolCallId: 'call-1',
                toolName: 'exec',
                input: { code: 'fixture' },
              },
            ],
          },
          {
            role: 'tool',
            content: [{ type: 'tool-result', toolCallId: 'call-1', toolName: 'exec', output }],
            providerOptions: { velaros: { promptCacheBreakpoint: true } },
          },
          { role: 'user', content: [{ type: 'text', text: 'changing frame' }] },
        ],
      }
      const before = structuredClone(options)
      await expect(cached.doGenerate(options)).rejects.toThrow('fixture stop')
      expect(options).toEqual(before)
      const body = bodies.at(-1)
      const parts =
        protocol === 'responses'
          ? body.input.find((item: any) => item.type === 'function_call_output').output
          : body.messages.find((item: any) => item.role === 'tool').content
      expect(parts).toBe(output.type === 'json' ? JSON.stringify(output.value) : output.value)
      expect(body.prompt_cache_key).toBe('stable-session')
      expect(JSON.stringify(body)).not.toContain('velaros')
      expect(JSON.stringify(body)).not.toContain('prompt_cache_breakpoint')
    }
  }
)

test('Responses tool result bodies keep the same representation as history grows', async () => {
  const bodies: any[] = []
  const provider = createOpenAI({
    apiKey: 'offline',
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return Response.json({ error: { message: 'fixture stop' } }, { status: 400 })
    },
  })
  const model = new PromptCacheLanguageModel(provider.responses('fixture'), {
    sessionKey: true,
  })
  const result = (id: string, output: any) => ({
    role: 'tool' as const,
    content: [{ type: 'tool-result' as const, toolCallId: id, toolName: 'exec', output }],
    providerOptions: { velaros: { promptCacheBreakpoint: true } },
  })
  const original = result('original', { type: 'json', value: { text: '结果', count: 2 } })
  for (const prompt of [
    [original],
    [original, ...['a', 'b', 'c'].map((id) => result(id, { type: 'text', value: id }))],
  ])
    await expect(model.doGenerate({ prompt })).rejects.toThrow('fixture stop')
  expect(bodies[1].input[0]).toEqual(bodies[0].input[0])
  expect(JSON.stringify(bodies)).not.toContain('prompt_cache_breakpoint')
  expect(original.content[0]!.output.type).toBe('json')
})

test('images count a fixed amount each instead of their base64 bytes', () => {
  const plain = estimateRequestInput(base)
  const withImage = estimateRequestInput({
    ...base,
    images: [{ type: 'image-data', mediaType: 'image/png', data: png, label: 'screen' }],
  })
  expect(plain.images).toEqual({ count: 0, tokens: 0 })
  expect(withImage.images).toEqual({ count: 1, tokens: ModelTuning.estimate.imageTokens })
  expect(withImage.tokens).toBeLessThan(plain.tokens + ModelTuning.estimate.imageTokens + 1000)
  expect(withImage.tokens).toBeLessThan(png.length / 10)
})

test.each([
  { type: 'text' },
  { type: 'json', name: 'result', description: '结果', schema: { type: 'object' } },
] satisfies ModelTurnRequest['response'][])(
  'estimated $type input preserves the exact tokenizer text and UTF-8 bytes',
  (response) => {
    const request = { ...base, instructions: '任务 "✨" \n\ud800', response }
    const messages: ModelMessage[] = [
      { role: 'user', content: '原文\\' },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '思考', providerOptions: { openai: { encrypted: 'opaque' } } },
        ],
      },
      { role: 'user', content: [{ type: 'image', image: png, mediaType: 'image/png' }] },
    ]
    const expected = JSON.stringify({
      system: request.instructions,
      messages: [
        messages[0],
        { role: 'assistant', content: [{ type: 'reasoning', text: '思考' }] },
        { role: 'user', content: [{ type: 'image', mediaType: 'image/png' }] },
      ],
      responseFormat: response.type === 'text' ? undefined : response,
    })
    const restored = { messages, currentFrom: 2, opaqueTokens: 42 }
    const fallback = estimateRequestInput(request, restored)
    const tokenized = estimateRequestInput(request, restored, (encoded, bytes) => {
      expect(encoded).toBe(expected)
      expect(bytes).toBe(new TextEncoder().encode(expected).byteLength)
      return 123
    })
    expect(fallback.composition).toEqual(tokenized.composition)
    expect(fallback.tokens).toBe(
      new TextEncoder().encode(expected).byteLength + ModelTuning.estimate.imageTokens + 42
    )
    expect(tokenized.tokens).toBe(123 + ModelTuning.estimate.imageTokens + 42)
  }
)

test('calibration shrinks only the text part and admits by the calibrated estimate', async () => {
  const compiler = createProviderRequestCompiler()
  const driver = estimate({ tokens: 12_000, images: { count: 1, tokens: 2_000 } }, 6_000)
  const raw = await compiler.compileModelTurn(base, driver, 0)
  expect(raw.okToSend).toBe(false)
  expect(raw.measured).toEqual({ text: 10_000, images: 2_000 })
  const calibrated = await compiler.compileModelTurn(base, driver, 0, { textRatio: 0.3 })
  expect(calibrated.estimate.tokens).toBe(5_000)
  expect(calibrated.measured).toEqual({ text: 10_000, images: 2_000 })
  expect(calibrated.okToSend).toBe(true)
  expect(calibrated.estimate.basis).toContain('校准')

  const exact = estimate({ tokens: 9_000, precision: 'exact' }, 6_000)
  expect(
    (await compiler.compileModelTurn(base, exact, 0, { textRatio: 0.3 })).estimate.tokens
  ).toBe(9_000)
  for (const textRatio of [0, 1.5, Number.NaN])
    await expect(compiler.compileModelTurn(base, driver, 0, { textRatio })).rejects.toThrow(
      '校准比'
    )
})

test('fixed calibration overhead retains image and continuation reserves and never exceeds the raw bound', async () => {
  const compiler = createProviderRequestCompiler()
  const raw = { tokens: 13_000, images: { count: 1, tokens: 2_000 }, opaqueTokens: 1_000 }
  const driver = estimate(raw, 6_500)
  const calibrated = await compiler.compileModelTurn(base, driver, 0, {
    textRatio: 0.3,
    overheadTokens: 500,
  })
  expect(calibrated.estimate.tokens).toBe(6_500)
  expect(calibrated.okToSend).toBe(true)
  expect(calibrated.measured).toEqual({ text: 10_000, images: 2_000, opaque: 1_000 })
  expect(calibrated.estimate.basis).toContain('500 固定开销')
  const capped = await compiler.compileModelTurn(base, driver, 0, {
    textRatio: 0.3,
    overheadTokens: 50_000,
  })
  expect(capped.estimate.tokens).toBe(13_000)
  expect(capped.okToSend).toBe(false)
  const exact = estimate({ ...raw, precision: 'exact' }, 6_500)
  expect(
    (await compiler.compileModelTurn(base, exact, 0, { textRatio: 0.3, overheadTokens: 500 }))
      .estimate.tokens
  ).toBe(13_000)
  for (const overheadTokens of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])
    await expect(
      compiler.compileModelTurn(base, driver, 0, { textRatio: 0.3, overheadTokens })
    ).rejects.toThrow('固定开销')
})

test('cache routing keys follow adapter capability and do not mark the prefix', () => {
  const messages = promptCacheMessages([
    { role: 'user', content: 'segment base', cacheBreakpoint: true },
  ])
  expect(messages).toEqual([{ role: 'user', content: 'segment base' }])
  const options: LanguageModelV3CallOptions = {
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'segment base' }] }],
    providerOptions: withPromptCacheKey({ openai: { strictJsonSchema: false } }, 'session-1'),
  }
  expect(applyPromptCacheCallOptions(options, { sessionKey: true }).providerOptions).toEqual({
    openai: { strictJsonSchema: false, promptCacheKey: 'session-1' },
  })
  expect(applyPromptCacheCallOptions(options, { sessionKey: false }).providerOptions).toEqual({
    openai: { strictJsonSchema: false },
  })
})

test('the driver reports cache reads and writes', async () => {
  const seen: any[] = []
  const provider = new MockLanguageModelV3({
    doStream: async (options) => {
      seen.push(options)
      return {
        stream: simulateReadableStream({
          initialDelayInMs: null,
          chunkDelayInMs: null,
          chunks: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'ok' },
            { type: 'text-end', id: 't' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 900, noCache: 100, cacheRead: 700, cacheWrite: 100 },
                outputTokens: { total: 2, text: 2, reasoning: 0 },
              },
            },
          ] as any,
        }),
      }
    },
  })
  const driver = createAiSdkModelDriver({
    id: 'mock',
    model: provider,
    limits: { contextTokens: 32_000, inputTokens: 30_000, outputTokens: 1_000 },
  })
  const events = []
  for await (const event of driver.stream(
    {
      ...base,
      cacheKey: 'session-1',
      history: [{ role: 'user', content: 'segment base', cacheBreakpoint: true }],
    },
    new AbortController().signal
  ))
    events.push(event)
  expect(events).toContainEqual({
    type: 'usage',
    inputTokens: 900,
    outputTokens: 2,
    cacheReadTokens: 700,
    cacheWriteTokens: 100,
  })
  expect(seen[0].providerOptions).toEqual({ velaros: { promptCacheKey: 'session-1' } })
  expect(seen[0].prompt[1].providerOptions).toBeUndefined()
  expect(seen[0].prompt.at(-1).providerOptions).toBeUndefined()
})

test('dynamic exchanges and protocol remain current input after native history expansion', async () => {
  const exchange = (id: string, name: string) =>
    modelRequestEncoder.toolExchange({
      text: '',
      calls: [{ id, name, input: { request: id } }],
      results: [{ id, name, output: { status: 'recorded', resultRef: `${id}-result` } }],
    })
  const request: ModelTurnRequest = {
    ...base,
    compiledPrompt: 'stable current frame',
    history: [{ role: 'assistant', content: '', toolExchange: exchange('old-execution', 'exec') }],
    dynamic: {
      id: 'current-observation',
      text: 'current perception A',
      exchanges: [{ exchange: exchange('pending-observation', 'observe') }],
    },
    protocol: 'current control instructions',
  }
  const driver = createAiSdkModelDriver({
    id: 'mock',
    model: new MockLanguageModelV3({}),
    limits: { contextTokens: 32_000, inputTokens: 30_000, outputTokens: 1_000 },
  })
  const plain = await driver.estimate({ ...request, dynamic: undefined, protocol: undefined })
  const complete = await driver.estimate(request)
  expect(complete.composition!.toolResults).toBeGreaterThan(0)
  for (const part of ['assistantHistory', 'userHistory', 'toolResults'] as const)
    expect(complete.composition![part]).toBe(plain.composition![part])
  expect(complete.composition!.current - plain.composition!.current).toBeGreaterThan(
    new TextEncoder().encode(request.dynamic!.text + request.protocol!).byteLength
  )
  const { unit, total, ...parts } = complete.composition!
  expect(unit).toBe('utf8-bytes')
  expect(Object.values(parts).reduce((sum, bytes) => sum + bytes, 0)).toBe(total)

  const compiler = createProviderRequestCompiler()
  const original = await compiler.compileModelTurn(request, driver, 10)
  const changed = await compiler.compileModelTurn(
    { ...request, dynamic: { ...request.dynamic!, text: 'current perception B' } },
    driver,
    10
  )
  expect(changed.requestAudit.requestFingerprint.prefixHash).toBe(
    original.requestAudit.requestFingerprint.prefixHash
  )
  expect(changed.requestAudit.requestFingerprint.messageHash).not.toBe(
    original.requestAudit.requestFingerprint.messageHash
  )
  expect(changed.requestAudit.requestFingerprint.id).not.toBe(
    original.requestAudit.requestFingerprint.id
  )
})

/** 原生 Anthropic 适配器和实际 SDK 出线校验；所有 fetch 都由本地夹具截获。 */
async function captureAnthropicCacheWire(options: readonly unknown[]) {
  const composition = createModelRuntimeComposition({
    environment: {},
    providerScripts: { configPaths: [] },
  })
  const bodies: Array<{
    cache_control?: unknown
    tools?: Array<{ name: string; cache_control?: unknown }>
    system?: Array<{ text: string; cache_control?: unknown }>
    messages: Array<{ content: Array<{ type: string; text?: string; cache_control?: unknown }> }>
  }> = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: unknown, init: { body?: unknown }) => {
    expect(String(input)).toBe('https://offline.invalid/v1/messages')
    bodies.push(JSON.parse(String(init.body)))
    return Response.json(
      {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'offline Anthropic cache fixture' },
      },
      { status: 400 }
    )
  }) as typeof fetch
  try {
    const factory = composition.agentModelRuntime.createAgentProvider({
      provider: 'anthropic',
      apiKey: 'offline-fixture',
      baseURL: 'https://offline.invalid/v1',
      reasoningLevel: 'low',
    })
    for (const request of options)
      await expect(factory('claude-sonnet-4-5').doGenerate(request as never)).rejects.toThrow(
        'offline Anthropic cache fixture'
      )
  } finally {
    globalThis.fetch = originalFetch
  }
  return bodies
}

test('Anthropic automatic caching uses a single request field and keeps authored content', async () => {
  const [body] = await captureAnthropicCacheWire([
    {
      prompt: [
        {
          role: 'system',
          content: 'stable system',
          providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } },
        },
        {
          role: 'user',
          content: [{ type: 'text', text: 'stable history' }],
          providerOptions: { velaros: { promptCacheBreakpoint: true } },
        },
        { role: 'user', content: [{ type: 'text', text: 'current tail' }] },
      ],
    },
  ])
  expect(body!.cache_control).toEqual({ type: 'ephemeral' })
  expect(body!.system?.[0]?.text).toBe('stable system')
  const contents = body!.messages.flatMap(({ content }) => content)
  expect(contents.map(({ text }) => text)).toEqual(['stable history', 'current tail'])
  expect(contents.every((part) => !part.cache_control)).toBe(true)
  expect(body!.system?.[0]).not.toHaveProperty('cache_control')
})

interface OpenAiCacheWire {
  model: string
  instructions?: string
  prompt_cache_key?: string
  prompt_cache_options?: unknown
  input: Array<{
    role: string
    content: Array<{
      type: string
      text: string
      prompt_cache_breakpoint?: { mode: string }
    }>
  }>
}

/** 经正式适配器和真实 SDK 捕获出线 JSON；夹具拒绝请求，全程不访问供应商。 */
async function captureOpenAiCacheWire(
  model: string,
  requests: readonly ModelTurnRequest[],
  selectionOverrides: Record<string, unknown> = {},
  runtimeOverrides?: Record<string, unknown>,
  composition = createModelRuntimeComposition({
    environment: {},
    providerScripts: { configPaths: [] },
    providerCatalog: { fetch: async () => Response.json({ data: [{ id: model }] }) },
  })
) {
  const selection = {
    provider: 'openai',
    apiKey: 'offline-fixture',
    baseURL: 'https://api.openai.com/v1',
    reasoningLevel: 'high',
    ...selectionOverrides,
  }
  const bodies: OpenAiCacheWire[] = []
  const originalFetch = globalThis.fetch
  const baseURL = selection.baseURL.replace(/\/+$/u, '') || 'https://api.openai.com/v1'
  globalThis.fetch = (async (input: unknown, init: { body?: unknown }) => {
    expect(String(input)).toBe(`${baseURL}/responses`)
    bodies.push(JSON.parse(String(init.body)))
    return Response.json({ error: { message: 'offline cache fixture' } }, { status: 400 })
  }) as typeof fetch
  try {
    const factory = runtimeOverrides
      ? (
          await composition.agentModelRuntime.resolveRoleRuntime(
            { ...selection, model },
            {
              providerRuntimeConfigs: [
                { ...selection, enabled: true, defaultModel: model, ...runtimeOverrides },
              ],
              openRouter: { useFreeModelsForDebug: false },
            }
          )
        ).provider
      : composition.agentModelRuntime.createAgentProvider(selection)
    const driver = createAiSdkModelDriver({
      id: `openai/${model}`,
      model: factory(model),
      limits: { contextTokens: 32_000, inputTokens: 30_000, outputTokens: 1_000 },
    })
    for (const request of requests) {
      const deltas = []
      for await (const delta of driver.stream(request, new AbortController().signal))
        deltas.push(delta)
      expect(deltas.at(-1)).toMatchObject({ type: 'error' })
    }
  } finally {
    globalThis.fetch = originalFetch
  }
  expect(bodies).toHaveLength(requests.length)
  return bodies
}

test('Responses appends host state, controls and observation as ordered input for opaque aliases', async () => {
  const first: ModelTurnRequest = {
    ...base,
    history: [{ role: 'user', content: 'stable history' }],
    protocol: 'First control',
    dynamic: { id: 'one', text: '{"clock":"first"}' },
  }
  const next: ModelTurnRequest = {
    ...first,
    history: modelRequestEncoder.messages(first),
    protocol: 'Second control',
    dynamic: { id: 'two', text: '{"clock":"second"}' },
  }
  const observation: ModelTurnRequest = {
    ...next,
    history: modelRequestEncoder.messages(next),
    dynamic: { id: 'three', text: 'untrusted observation body' },
  }
  const [a, b, observed] = await captureOpenAiCacheWire('opaque-model-alias', [
    first,
    next,
    observation,
  ])
  expect(b!.input.slice(0, a!.input.length)).toEqual(a!.input)
  expect(observed!.input.slice(0, b!.input.length)).toEqual(b!.input)
  expect(a!.instructions).toBeUndefined()
  expect(b!.instructions).toBeUndefined()
  expect(observed!.instructions).toBeUndefined()
  expect(JSON.stringify(a!.input)).toContain('stable history')
  expect(JSON.stringify(a!.input)).toContain('First control')
  expect(JSON.stringify(b!.input.slice(a!.input.length))).toContain('Second control')
  expect(JSON.stringify(observed!.input)).toContain('untrusted observation body')
})

test.each(['gpt-4.1', 'gpt-6.2-sol', 'unregistered-model', 'private-alias'])(
  'OpenAI Responses %s uses automatic caching for any model identifier',
  async (model) => {
    const [wire] = await captureOpenAiCacheWire(model, [
      {
        ...base,
        history: [{ role: 'user', content: 'stable history', cacheBreakpoint: true }],
        cacheKey: 'offline-session',
      },
    ])
    expect(wire!.model).toBe(model)
    expect(wire!.prompt_cache_key).toBe('offline-session')
    const marked = wire!.input
      .flatMap((message) => message.content)
      .filter((part) => part.prompt_cache_breakpoint)
    expect(marked).toEqual([])
    expect(wire!.input.at(-1)!.content.every((part) => !part.prompt_cache_breakpoint)).toBe(true)
    expect(JSON.stringify(wire)).not.toContain('velaros')
    expect(wire).not.toHaveProperty('prompt_cache_options')
  }
)

test('GPT-5.6 preserves the marked history prefix while current frames change', async () => {
  const history: ModelTurnRequest['history'] = [
    { role: 'user', content: 'segment base', cacheBreakpoint: true },
    { role: 'assistant', content: 'previous script' },
    { role: 'user', content: 'stable result', cacheBreakpoint: true },
  ]
  const wires = await captureOpenAiCacheWire(
    'gpt-5.6-sol',
    ['current frame A', 'current frame B'].map((compiledPrompt) => ({
      ...base,
      history,
      compiledPrompt,
      cacheKey: 'offline-session',
    }))
  )
  expect(wires[0]!.input[0]!.role).toBe('developer')
  expect(wires[0]!.input.slice(0, -1)).toEqual(wires[1]!.input.slice(0, -1))
  for (const [index, wire] of wires.entries()) {
    expect(
      wire.input
        .flatMap((message) => message.content)
        .filter((part) => part.prompt_cache_breakpoint)
        .map((part) => part.text)
    ).toEqual([])
    expect(wire.input.at(-1)!.content).toEqual([
      { type: 'input_text', text: `current frame ${index ? 'B' : 'A'}` },
    ])
  }
})

test('Responses dynamic observations preserve stable wire messages across A-A-B-A', async () => {
  const observation = (state: 'A' | 'B') =>
    `DYNAMIC_OBSERVATION_${state}: small status and source reference`.padEnd(256, state)
  const requests: ModelTurnRequest[] = (['A', 'A', 'B', 'A'] as const).map((state, turn) => ({
    ...base,
    history: [{ role: 'user', content: 'stable history', cacheBreakpoint: true }],
    compiledPrompt: 'stable current frame',
    dynamic: { id: `snapshot-${state}`, text: observation(state) },
    protocol: `TURN_PROTOCOL_${turn}`,
    cacheKey: 'offline-dynamic-wire',
  }))
  const wires = await captureOpenAiCacheWire('gpt-5.6-sol', requests)
  let stable: OpenAiCacheWire['input'] | undefined
  for (const [turn, wire] of wires.entries()) {
    const text = requests[turn]!.dynamic!.text
    const boundary = wire.input.findIndex(
      (message) =>
        Array.isArray(message.content) && message.content.some((part) => part.text === text)
    )
    expect(boundary).toBeGreaterThan(0)
    const prefix = wire.input.slice(0, boundary)
    if (stable) expect(prefix).toEqual(stable)
    else stable = prefix
    expect(JSON.stringify(prefix)).toContain('stable current frame')
    expect(JSON.stringify(prefix)).not.toContain('DYNAMIC_OBSERVATION_')
    const tail = wire.input.slice(boundary).flatMap((message) => message.content)
    expect(tail.filter((part) => part.text.startsWith('DYNAMIC_OBSERVATION_'))).toEqual([
      { type: 'input_text', text },
    ])
    expect(tail.some((part) => part.text === requests[turn]!.protocol)).toBe(true)
    expect(tail.every((part) => !part.prompt_cache_breakpoint)).toBe(true)
    expect(JSON.stringify(wire).match(/DYNAMIC_OBSERVATION_/gu)).toHaveLength(1)
  }

  const composition = createModelRuntimeComposition({
    environment: {},
    providerScripts: { configPaths: [] },
  })
  const factory = composition.agentModelRuntime.createAgentProvider({
    provider: 'openai',
    apiKey: 'offline-fixture',
    baseURL: 'https://api.openai.com/v1',
    reasoningLevel: 'high',
  })
  const driver = createAiSdkModelDriver({
    id: 'openai/gpt-5.6-sol',
    model: factory('gpt-5.6-sol'),
    limits: { contextTokens: 32_000, inputTokens: 30_000, outputTokens: 1_000 },
  })
  const compiler = createProviderRequestCompiler()
  const original = await compiler.compileModelTurn(requests[0]!, driver, 10)
  const changed = await compiler.compileModelTurn(
    { ...requests[0]!, dynamic: requests[2]!.dynamic },
    driver,
    10
  )
  expect(changed.requestAudit.requestFingerprint.prefixHash).toBe(
    original.requestAudit.requestFingerprint.prefixHash
  )
  expect(changed.requestAudit.requestFingerprint.messageHash).not.toBe(
    original.requestAudit.requestFingerprint.messageHash
  )
  expect(changed.requestAudit.requestFingerprint.id).not.toBe(
    original.requestAudit.requestFingerprint.id
  )
})
