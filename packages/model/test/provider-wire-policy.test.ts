/**
 * @test-meta
 * title: 模型线路的自动缓存与协议回退
 * summary: 经真实 SDK 捕获内置适配器的出线请求，核对无显式断点、协议字段和明确拒绝后的兼容行为。
 * area: package
 */
import type { LanguageModelV3, LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { expect, test } from 'bun:test'

import { CustomModelProviderIds } from '../src/contract/constants.js'
import { createAiSdkModelDriver, createModelRuntimeComposition } from '../src/index.js'
import type { ChatProviderId } from '../src/types/model.js'

const request: LanguageModelV3CallOptions = {
  prompt: [
    { role: 'system', content: 'stable instructions' },
    { role: 'user', content: [{ type: 'text', text: 'stable history' }] },
    { role: 'user', content: [{ type: 'text', text: 'changing suffix' }] },
  ],
  providerOptions: { velaros: { promptCacheKey: 'fixture-session' } },
  tools: [
    { type: 'function', name: 'fixture_tool', inputSchema: { type: 'object', properties: {} } },
  ],
  maxOutputTokens: 512,
}

test.each([
  ['openai', '/responses', 'prompt_cache_key', 'reasoning'],
  ['openai-responses', '/responses', 'prompt_cache_key', 'reasoning'],
  ['openai-compatible-gateway', '/chat/completions', undefined, 'reasoning_effort'],
  ['openrouter', '/chat/completions', 'session_id', 'reasoning'],
  ['anthropic', '/messages', undefined, 'thinking'],
  ['anthropic-messages', '/messages', undefined, 'thinking'],
  ['google', ':generateContent', undefined, 'generationConfig'],
  ['deepseek', '/chat/completions', undefined, 'reasoning_effort'],
  ['qwen', '/chat/completions', undefined, 'thinking_budget'],
  ['xai', '/chat/completions', undefined, 'reasoning_effort'],
  ['moonshot', '/chat/completions', undefined, 'reasoning_effort'],
  ['zhipu', '/chat/completions', undefined, 'reasoning_effort'],
  ['mistral', '/chat/completions', undefined, 'reasoning_effort'],
  ['minimax', '/chat/completions', undefined, 'reasoning_effort'],
  ['groq', '/chat/completions', undefined, 'reasoning_effort'],
  ['volcengine', '/chat/completions', undefined, 'reasoning_effort'],
  ['lmstudio', '/chat/completions', undefined, 'reasoning_effort'],
  ['ollama', '/chat/completions', undefined, undefined],
] as const)(
  'adapter %s carries its own cache and reasoning fields for an opaque model alias',
  async (provider, suffix, session, reasoning) => {
    const sent: { url: string; body: Record<string, unknown> }[] = []
    const composition = createModelRuntimeComposition({
      fetch: async (url, init) => {
        sent.push({ url: String(url), body: JSON.parse(String(init?.body)) })
        return Response.json(
          {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              code: 400,
              status: 'INVALID_ARGUMENT',
              message: 'fixture stop',
            },
          },
          { status: 400 }
        )
      },
    })
    const model = composition.agentModelRuntime.createAgentProvider({
      provider,
      baseURL: 'https://wire.invalid/v1',
      apiKey: 'fixture',
      reasoningLevel: 'high',
    })('unregistered-alias')
    await expect(model.doGenerate(request)).rejects.toThrow('fixture stop')
    expect(sent).toHaveLength(1)
    const { url, body } = sent[0]!
    expect(new URL(url).pathname).toEndWith(suffix)
    for (const field of ['session_id', 'prompt_cache_key']) {
      if (field === session) expect(body[field]).toBe('fixture-session')
      else expect(body).not.toHaveProperty(field)
    }
    if (provider === 'anthropic' || provider === 'anthropic-messages' || provider === 'openrouter')
      expect(body.cache_control).toEqual({ type: 'ephemeral' })
    else expect(body).not.toHaveProperty('cache_control')
    if (reasoning) expect(body).toHaveProperty(reasoning)
    const serialized = JSON.stringify(body)
    expect(serialized).toContain('stable history')
    expect(serialized).toContain('changing suffix')
    expect(serialized).toContain('fixture_tool')
    expect(serialized).not.toMatch(
      /prompt_cache_breakpoint|prompt_cache_options|promptCacheBreakpoint|velaros/u
    )
  }
)

test('Responses decisions on the Ark endpoint reserve output for JSON without changing work or unrelated endpoints', async () => {
  const bodies: Record<string, unknown>[] = []
  const composition = createModelRuntimeComposition({
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      bodies.push(body)
      return Response.json(
        { error: { message: body.thinking ? 'thinking is not supported' : 'fixture stop' } },
        { status: 400 }
      )
    },
  })
  const provider = (baseURL: string) =>
    composition.agentModelRuntime.createAgentProvider({
      provider: 'openai-responses',
      baseURL,
      apiKey: 'fixture',
      reasoningLevel: 'high',
    })
  const ark = provider('https://ark.cn-beijing.volces.com/api/v3/')
  const other = provider('https://wire.invalid/v1')
  for (const model of [
    ark('alias'),
    ark('alias', { purpose: 'decision' }),
    ark('alias', { purpose: 'decision' }),
    other('alias', { purpose: 'decision' }),
    ark('alias'),
  ])
    await expect(model.doGenerate(request)).rejects.toThrow('fixture stop')
  expect(
    bodies.map((b) => [(b.reasoning as { effort?: string } | undefined)?.effort, b.thinking])
  ).toEqual([
    ['high', undefined],
    [undefined, { type: 'disabled' }],
    [undefined, undefined],
    [undefined, undefined],
    ['low', undefined],
    ['high', undefined],
  ])
  for (const body of bodies) expect(body.prompt_cache_key).toBe('fixture-session')
})

test('explicit assistant effort overrides automatic decisions without changing the work model', async () => {
  const efforts: unknown[] = []
  const composition = createModelRuntimeComposition({
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      efforts.push(body.reasoning?.effort ?? body.thinking?.type)
      return Response.json({ error: { message: 'fixture stop' } }, { status: 400 })
    },
  })
  const provider = composition.agentModelRuntime.createAgentProvider({
    provider: 'openai-responses',
    baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
    apiKey: 'fixture',
    reasoningLevel: 'high',
  })
  for (const options of [
    { purpose: 'decision' },
    { purpose: 'decision', auxiliaryReasoningLevel: 'medium' },
    { purpose: 'auxiliary', auxiliaryReasoningLevel: 'max' },
    { purpose: 'decision' },
    {},
  ] as const)
    await expect(provider('alias', options).doGenerate(request)).rejects.toThrow('fixture stop')
  expect(efforts).toEqual(['disabled', 'medium', 'max', 'disabled', 'high'])
})

test('short decisions isolate thinking opt-out and its rejection from ordinary turns', async () => {
  const bodies: Record<string, unknown>[] = []
  const composition = createModelRuntimeComposition({
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      bodies.push(body)
      return Response.json(
        { error: { message: body.thinking ? 'thinking is not supported' : 'fixture stop' } },
        { status: 400 }
      )
    },
  })
  const provider = composition.agentModelRuntime.createAgentProvider({
    provider: 'volcengine',
    baseURL: 'https://wire.invalid/v1',
    apiKey: 'fixture',
    reasoningLevel: 'high',
  })
  for (const purpose of [undefined, 'decision', 'decision', 'auxiliary', undefined] as const) {
    await expect(provider('alias', purpose ? { purpose } : {}).doGenerate(request)).rejects.toThrow(
      'fixture stop'
    )
  }
  expect(bodies.map((b) => [b.reasoning_effort, b.thinking])).toEqual([
    ['high', undefined],
    [undefined, { type: 'disabled' }],
    [undefined, undefined],
    [undefined, undefined],
    ['low', undefined],
    ['high', undefined],
  ])
  for (const body of bodies) expect(body).not.toHaveProperty('purpose')
})

test.each(CustomModelProviderIds)(
  '%s keeps prior wire input intact across tool and user turns',
  async (provider) => {
    const bodies: Record<string, unknown>[] = []
    const capture: typeof globalThis.fetch = (async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return Response.json(
        {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            code: 400,
            status: 'INVALID_ARGUMENT',
            message: 'fixture stop',
          },
        },
        { status: 400 }
      )
    }) as typeof globalThis.fetch
    const composition = createModelRuntimeComposition({
      fetch: capture,
      providerScripts: { configPaths: [] },
    })
    const baseURL = 'https://wire.invalid/v1'
    if (provider === 'velar-dev' || provider === 'velaros')
      composition.velarCloudRuntime.registerProvider(provider, { baseURL, fetch: capture })
    const model = composition.modelAdapterRegistry.createLanguageModelFactory({
      provider,
      baseURL,
      apiKey: 'fixture',
      ...(provider === 'custom' && {
        adapter: {
          source: `module.exports = {createLanguageModelFactory({config, helpers}) { return id => helpers.createAnthropic({baseURL: config.baseURL, apiKey: config.apiKey})(id) }}`,
        },
      }),
    })(
      provider === 'velaros'
        ? 'velaros/auto'
        : provider === 'velar-dev'
          ? 'velar-dev/Z3B0LTUuNC1taW5p'
          : 'opaque-alias'
    ) as LanguageModelV3
    const prompt = [...request.prompt]
    await expect(model.doGenerate({ ...request, prompt })).rejects.toThrow('fixture stop')
    prompt.push(
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'fixture_tool', input: {} }],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call_1',
            toolName: 'fixture_tool',
            output: { type: 'text', value: 'receipt' },
          },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'updated observation' }] }
    )
    await expect(model.doGenerate({ ...request, prompt })).rejects.toThrow('fixture stop')
    prompt.push(
      { role: 'assistant', content: [{ type: 'text', text: 'finished' }] },
      { role: 'user', content: [{ type: 'text', text: 'next task' }] }
    )
    await expect(model.doGenerate({ ...request, prompt })).rejects.toThrow('fixture stop')
    expect(bodies).toHaveLength(3)
    const field = ['input', 'messages', 'contents'].find((key) => Array.isArray(bodies[0]![key]))!
    for (const index of [1, 2]) {
      const previous = bodies[index - 1]![field] as unknown[]
      const current = bodies[index]![field] as unknown[]
      expect(current.length).toBeGreaterThan(previous.length)
      expect({ ...bodies[index], [field]: current.slice(0, previous.length) }).toEqual(
        bodies[index - 1]!
      )
    }
  }
)

test('Anthropic Messages accepts a custom URL and model over HTTP', async () => {
  const received: { path: string; key: string | null; body: Record<string, unknown> }[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      received.push({
        path: new URL(request.url).pathname,
        key: request.headers.get('x-api-key'),
        body: await request.json(),
      })
      return Response.json({
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        model: 'custom-model',
        content: [{ type: 'text', text: 'pong' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 1 },
      })
    },
  })
  try {
    const composition = createModelRuntimeComposition()
    const selection = {
      provider: 'anthropic-messages',
      baseURL: `http://127.0.0.1:${server.port}/gateway/v1/messages/`,
      apiKey: 'fixture-key',
    } as const
    expect(composition.providerCollection.resolveModel(selection.provider, 'custom-model')).toBe(
      'custom-model'
    )
    const generate = composition.agentModelRuntime.createAgentProvider(selection)('custom-model')
    const result = await generate.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      maxOutputTokens: 64,
    })
    expect(result.content).toContainEqual({ type: 'text', text: 'pong' })
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({
      path: '/gateway/v1/messages',
      key: 'fixture-key',
      body: { model: 'custom-model', max_tokens: 64 },
    })
  } finally {
    server.stop(true)
  }
})

test.each([
  ['anthropic', 'cache_control'],
  ['openrouter', 'cache_control'],
  ['openrouter', 'session_id'],
  ['openai-responses', 'prompt_cache_key'],
] as const)(
  'adapter %s retries an explicitly refused automatic cache field %s once',
  async (provider, field) => {
    const bodies: Record<string, unknown>[] = []
    const composition = createModelRuntimeComposition({
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        const error =
          bodies.length === 1
            ? { code: 'unsupported_parameter', param: field }
            : { type: 'invalid_request_error', message: 'fixture stop' }
        return Response.json({ type: 'error', error }, { status: 400 })
      },
    })
    const model = composition.agentModelRuntime.createAgentProvider({
      provider,
      baseURL: 'https://wire.invalid/v1',
      apiKey: 'fixture',
      reasoningLevel: 'high',
    })('unregistered-alias')
    await expect(model.doGenerate(request)).rejects.toThrow('fixture stop')
    await expect(model.doGenerate(request)).rejects.toThrow('fixture stop')
    expect(bodies).toHaveLength(3)
    const { [field]: removed, ...automaticDefault } = bodies[0]!
    expect(removed).toEqual(field === 'cache_control' ? { type: 'ephemeral' } : 'fixture-session')
    expect(bodies.slice(1)).toEqual([automaticDefault, automaticDefault])
  }
)

test.each([
  [405, 'method_not_allowed', true],
  [404, 'unsupported_endpoint', true],
  [404, 'model_not_found', false],
  [401, 'unauthorized', false],
  [429, 'rate_limit', false],
  [500, 'server_error', false],
] as const)(
  'Responses fallback handles %i %s at the protocol boundary',
  async (status, code, fallback) => {
    const paths: string[] = []
    const bodies: Record<string, unknown>[] = []
    const composition = createModelRuntimeComposition({
      fetch: async (input, init) => {
        const path = new URL(String(input)).pathname
        paths.push(path)
        bodies.push(JSON.parse(String(init?.body)))
        return path.endsWith('/responses')
          ? Response.json({ error: { code, message: 'responses fixture' } }, { status })
          : Response.json({ error: { message: 'chat fixture' } }, { status: 400 })
      },
    })
    const model = composition.agentModelRuntime.createAgentProvider({
      provider: 'openai-responses' satisfies ChatProviderId,
      baseURL: 'https://wire.invalid/v1',
      apiKey: 'fixture',
      reasoningLevel: 'high',
    })('unregistered-alias')
    const message = fallback ? 'chat fixture' : 'responses fixture'
    await expect(model.doGenerate(request)).rejects.toThrow(message)
    await expect(model.doGenerate(request)).rejects.toThrow(message)
    expect(paths).toEqual(
      fallback
        ? ['/v1/responses', '/v1/chat/completions', '/v1/chat/completions']
        : ['/v1/responses', '/v1/responses']
    )
    if (fallback) {
      expect(bodies[1]).toHaveProperty('messages')
      expect(bodies[1]).not.toHaveProperty('input')
      expect(bodies[1]).not.toHaveProperty('prompt_cache_key')
      expect(bodies[1]).toEqual(bodies[2])
      expect(JSON.stringify(bodies[1])).toContain('changing suffix')
    }
  }
)

test('Anthropic changes an explicitly rejected adaptive format to the numeric budget', async () => {
  const bodies: Record<string, unknown>[] = []
  const composition = createModelRuntimeComposition({
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return Response.json(
        {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message:
              bodies.length === 1 ? 'thinking.type: adaptive is not supported' : 'fixture stop',
          },
        },
        { status: 400 }
      )
    },
  })
  const model = composition.agentModelRuntime.createAgentProvider({
    provider: 'anthropic',
    baseURL: 'https://wire.invalid/v1',
    apiKey: 'fixture',
    reasoningLevel: 'high',
  })('unregistered-alias')
  const options = { ...request, maxOutputTokens: 8192 }
  await expect(model.doGenerate(options)).rejects.toThrow('fixture stop')
  await expect(model.doGenerate(options)).rejects.toThrow('fixture stop')
  expect(bodies.map((body) => body.thinking)).toEqual([
    { type: 'adaptive', display: 'summarized' },
    { type: 'enabled', budget_tokens: expect.any(Number) },
    { type: 'enabled', budget_tokens: expect.any(Number) },
  ])
  expect(bodies[1]).toEqual(bodies[2])
  expect(bodies[1]?.messages).toEqual(bodies[0]?.messages)
})

test.each([
  ['missing', {}, undefined, undefined],
  ['only write', { prompt_tokens_details: { cache_write_tokens: 997 } }, undefined, 997],
  [
    'explicit zero wins',
    {
      prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 997 },
      prompt_cache_hit_tokens: 810,
    },
    0,
    997,
  ],
  [
    'standard',
    { prompt_tokens_details: { cached_tokens: 810, cache_write_tokens: 170 } },
    810,
    170,
  ],
  ['hit extension', { prompt_cache_hit_tokens: 810 }, 810, undefined],
  ['input details', { input_tokens_details: { cached_tokens: 810 } }, 810, undefined],
  ['gateway buckets', { cache_read_input_tokens: 810, cache_creation_input_tokens: 170 }, 810, 170],
  ['invalid hit', { prompt_cache_hit_tokens: 1001 }, undefined, undefined],
  [
    'inconsistent write',
    { prompt_tokens_details: { cached_tokens: 810, cache_write_tokens: 997 } },
    810,
    undefined,
  ],
] as const)(
  'INV-17 streamed chat cache usage respects wire facts: %s',
  async (_name, fields, read, write) => {
    const composition = createModelRuntimeComposition({
      fetch: async () => {
        const counts = { prompt_tokens: 1000, completion_tokens: 3, total_tokens: 1003 }
        const chunks = [
          {
            choices: [
              { index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
            ],
            usage: { ...counts, prompt_tokens_details: { cached_tokens: 1 } },
          },
          { choices: [], usage: { ...counts, ...fields } },
        ]
        return new Response(
          chunks
            .map(
              (chunk) =>
                `data: ${JSON.stringify({ id: 'test', model: 'alias', created: 1, object: 'chat.completion.chunk', ...chunk })}\n\n`
            )
            .join('') + 'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } }
        )
      },
    })
    const model = composition.agentModelRuntime.createAgentProvider({
      provider: 'openai-compatible-gateway',
      baseURL: 'https://wire.invalid/v1',
      apiKey: 'fixture',
    })('alias')
    const driver = createAiSdkModelDriver({
      id: 'fixture',
      model,
      limits: { inputTokens: 30000, outputTokens: 1000, contextTokens: 32000 },
    })
    const events = []
    for await (const event of driver.stream(
      {
        instructions: 'fixture',
        materials: [],
        mode: 'work',
        response: { type: 'text' },
        outputTokens: 100,
      },
      new AbortController().signal
    ))
      events.push(event)
    expect(events.at(-1)?.type).toBe('finish')
    const usages = events.filter((event) => event.type === 'usage')
    expect(usages).toHaveLength(1)
    expect(usages[0]).toMatchObject({ inputTokens: 1000, outputTokens: 3 })
    expect(usages[0]?.cacheReadTokens).toBe(read)
    expect(usages[0]?.cacheWriteTokens).toBe(write)
  }
)

test('unsupported structured output keeps the same schema and switches to text once', async () => {
  const bodies: Record<string, unknown>[] = []
  const composition = createModelRuntimeComposition({
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      bodies.push(body)
      if (body.response_format)
        return Response.json(
          {
            error: {
              code: 'unsupported_parameter',
              param: 'response_format',
              message: 'provider does not implement structured responses',
            },
          },
          { status: 400 }
        )
      return Response.json({
        id: 'fixture',
        model: 'unregistered-alias',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: '{"value":42}' },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: 20,
          completion_tokens: 5,
          prompt_tokens_details: { cached_tokens: 10 },
        },
      })
    },
  })
  const model = composition.agentModelRuntime.createAgentProvider({
    provider: 'openai-compatible-gateway',
    baseURL: 'https://wire.invalid/v1',
    apiKey: 'fixture',
  })('unregistered-alias')
  const schema = { type: 'object', properties: { value: { type: 'number' } }, required: ['value'] }
  const options = { ...request, responseFormat: { type: 'json', schema } } as const
  const result = await model.doGenerate(options)
  expect(result.content).toEqual([{ type: 'text', text: '{"value":42}' }])
  await model.doGenerate(options)
  expect(bodies).toHaveLength(3)
  expect(bodies[0]).toHaveProperty('response_format')
  expect(bodies[1]).not.toHaveProperty('response_format')
  expect(JSON.stringify(bodies[1]?.messages)).toContain(
    JSON.stringify(JSON.stringify(schema)).slice(1, -1)
  )
  expect(JSON.stringify(bodies[1]?.messages)).toContain('changing suffix')
  expect(bodies[1]).toEqual(bodies[2])
  expect(result.usage.inputTokens.cacheRead).toBe(10)
})

test.each(['uploaded', 'registered'] as const)(
  'Anthropic SDK selected by a %s adapter uses automatic caching',
  async (kind) => {
    const bodies: Record<string, unknown>[] = []
    const composition = createModelRuntimeComposition({
      providerScripts: { configPaths: [] },
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return Response.json(
          {
            type: 'error',
            error:
              bodies.length === 1
                ? { code: 'unsupported_parameter', param: 'cache_control' }
                : { type: 'invalid_request_error', message: 'fixture stop' },
          },
          { status: 400 }
        )
      },
    })
    const factorySource = `createLanguageModelFactory({ config, helpers }) {
    return modelId => helpers.createAnthropic({ name: 'fixture-sdk-name', baseURL: config.baseURL, apiKey: config.apiKey })(modelId)
  }`
    const baseURL = 'https://wire.invalid/v1'
    const id = 'fixture-anthropic-sdk' as ChatProviderId
    if (kind === 'registered')
      composition.providerScriptRegistry.registerSource({
        scriptPath: 'fixture-anthropic-sdk.cjs',
        source: `module.exports = {
        manifest: {
          id: '${id}', label: 'Fixture', description: 'Offline fixture', defaultBaseURL: '${baseURL}',
          defaultModel: 'opaque-alias', models: [{ id: 'opaque-alias', label: 'Fixture' }]
        },
        ${factorySource}
      }`,
      })
    const model = composition.modelAdapterRegistry.createLanguageModelFactory({
      provider: kind === 'registered' ? id : 'custom',
      apiKey: 'fixture',
      baseURL,
      ...(kind === 'uploaded'
        ? { adapter: { source: `module.exports = { ${factorySource} }` } }
        : {}),
    })('opaque-alias') as LanguageModelV3
    await expect(model.doGenerate(request)).rejects.toThrow('fixture stop')
    expect(bodies).toHaveLength(2)
    expect(bodies[0]?.cache_control).toEqual({ type: 'ephemeral' })
    expect(bodies[1]).not.toHaveProperty('cache_control')
    expect(bodies[1]?.messages).toEqual(bodies[0]?.messages)
  }
)
