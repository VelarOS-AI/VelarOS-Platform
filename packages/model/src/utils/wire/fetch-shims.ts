import { isPlainObject, isString, Log, optionalWhen, readBoundedBytes } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'

import type { OpenAIModelFetch } from '../../types/adapters'
import { ModelTuning } from '../tuning'

/** 移除 AI SDK 在没有 key 时自动生成的空 Bearer 头；本地服务收到它会当成非法凭据。 */
export function stripBlankAuthorization<TInit extends { headers?: HeadersInit }>(
  init: Optional<TInit>
): Optional<TInit> {
  if (!init?.headers) return init

  const headers = new Headers(init.headers)
  const authorization = headers.get('Authorization') ?? ''

  if (authorization.trim() === 'Bearer') {
    headers.delete('Authorization')
  }

  return {
    ...init,
    headers,
  }
}

/** 这次请求是不是打到 chat/completions；只有它接受 Ollama 的 `options.num_ctx`。 */
export function isChatCompletionsRequest(input: unknown): boolean {
  const url = input instanceof Request ? input.url : isString(input) ? input : String(input)

  return /\/chat\/completions(?:\?|$)/u.test(url)
}

/** 把 Ollama 的原生 `options.num_ctx` 注进请求体；注不进去就原样放行，不让兼容层把请求打坏。 */
export function injectOllamaContextWindow<TInit extends object>(
  init: Optional<TInit>,
  contextWindow: number
): Optional<TInit> {
  const rawBody = (init as { body?: unknown } | undefined)?.body
  if (!isString(rawBody)) return init

  try {
    const body = JSON.parse(rawBody)
    if (!isPlainObject(body)) return init

    const options = isPlainObject(body.options) ? body.options : {}
    return {
      ...init,
      body: JSON.stringify({
        ...body,
        options: {
          ...options,
          num_ctx: contextWindow,
        },
      }),
    } as TInit
  } catch (error) {
    Log.tag('OpenAICompatibleModelAdapter').debug('注入 Ollama 上下文窗口失败，保留原始请求体', {
      error,
    })
    return init
  }
}

/** 往 JSON 请求体里合并几个顶层字段；解析不出 JSON 时原样放行，不让兼容层把请求打坏。 */
export function mergeJsonRequestBody<TInit extends object>(
  init: Optional<TInit>,
  merge: (body: Record<string, unknown>) => Record<string, unknown>
): Optional<TInit> {
  const rawBody = (init as { body?: unknown } | undefined)?.body
  if (!isString(rawBody)) return init

  try {
    const body = JSON.parse(rawBody)
    if (!isPlainObject(body)) return init

    return {
      ...init,
      body: JSON.stringify(merge(body)),
    } as TInit
  } catch (error) {
    Log.tag('OpenAIModelAdapter').debug('注入 OpenRouter 路由请求体失败，保留原始初始化参数', {
      error,
    })
    return init
  }
}

/** 请求体是 JSON 对象就解析出来；不是字符串、解析不了或不是对象时返回 undefined。 */
export function readJsonRequestBody<TInit extends object>(
  init: Optional<TInit>
): Optional<Record<string, unknown>> {
  const rawBody = (init as { body?: unknown } | undefined)?.body
  if (!isString(rawBody)) return undefined

  try {
    const body: unknown = JSON.parse(rawBody)
    return optionalWhen(isPlainObject, body)
  } catch (error) {
    Log.tag('OpenAIModelAdapter').debug('请求体不是 JSON，按没有请求体处理', { error })
    return undefined
  }
}

/** 读取用于结构化诊断的完整错误正文，超过限额时让调用方按空正文处理。 */
export async function readProviderErrorBody(
  response: Response,
  signal?: AbortSignal
): Promise<string> {
  if (!response.body) return ''
  try {
    const bytes = await readBoundedBytes(response.body, ModelTuning.errors.providerErrorBodyBytes, {
      signal,
    })
    return new TextDecoder().decode(bytes)
  } catch (error) {
    if (error instanceof AppError && error.code === 'LIMIT') return ''
    throw error
  }
}

/** 兼容网关明确拒绝新增的可选请求字段时，该连接继续用原协议请求。 */
export function withOptionalWireField(
  field: string,
  fetch: OpenAIModelFetch = (input, init) => globalThis.fetch(input, init)
): OpenAIModelFetch {
  let unsupported = false
  return async (input, init) => {
    const omitField = (body: Record<string, unknown>) => {
      delete body[field]
      return fetch(input, { ...init, body: JSON.stringify(body) })
    }
    if (unsupported) {
      const body = readJsonRequestBody(init)
      return body && Object.hasOwn(body, field) ? omitField(body) : fetch(input, init)
    }
    // 正常请求直接透传，首次收到明确拒绝时才读取原始请求体。
    const response = await fetch(input, init)
    if (![400, 422].includes(response.status)) return response
    const signal = init?.signal ?? undefined
    let matched = false
    try {
      const value: unknown = JSON.parse(await readProviderErrorBody(response.clone(), signal))
      if (isPlainObject(value) && isPlainObject(value.error)) {
        const { code, param, message } = value.error
        matched =
          (param === field &&
            ['unsupported_parameter', 'unknown_parameter'].includes(String(code))) ||
          (isString(message) &&
            [
              `unknown parameter: '${field}'`,
              `unsupported parameter: '${field}'`,
              `${field}: extra inputs are not permitted`,
            ].includes(message.trim().toLowerCase().replace(/\.$/u, '')))
      }
    } catch (error) {
      signal?.throwIfAborted()
      Log.tag('ModelWire').debug('无法识别可选参数被拒的响应', { error })
    }
    if (!matched) return response
    const body = readJsonRequestBody(init)
    if (!body || !Object.hasOwn(body, field)) return response
    unsupported = true
    void response.body?.cancel().catch((error: unknown) => {
      Log.tag('ModelWire').debug('关闭参数回退前的响应失败', { error })
    })
    signal?.throwIfAborted()
    return omitField(body)
  }
}

/** 为通过脚本接入的 Messages SDK 启用自动缓存，独立于 SDK 实例名。 */
export function withAnthropicAutomaticCache(fetch?: OpenAIModelFetch): OpenAIModelFetch {
  const send = withOptionalWireField('cache_control', fetch)
  return (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (!/\/messages(?:\?|$)/u.test(url)) return send(input, init)
    return send(
      input,
      mergeJsonRequestBody(init, (body) => ({
        cache_control: { type: 'ephemeral' },
        ...body,
      }))
    )
  }
}

/** 读错误响应的短前缀做诊断，达到字符或字节上限即停止。 */
export async function readResponseSummary(response: Response): Promise<string> {
  if (!response.body) return '服务端未返回正文'
  if (response.bodyUsed) return '服务端未返回可读正文'
  let reader: Optional<ReadableStreamDefaultReader<Uint8Array>>
  let completed = false
  try {
    reader = response.body.getReader()
    const decoder = new TextDecoder()
    const { velarEmbeddingSummaryChars: maxChars, velarEmbeddingSummaryBytes: maxBytes } =
      ModelTuning.errors
    let remaining = maxBytes
    let text = ''
    while (remaining > 0) {
      const { done, value } = await reader.read()
      if (done) {
        completed = true
        text += decoder.decode()
        break
      }
      const prefix = value.subarray(0, remaining)
      remaining -= prefix.byteLength
      text += decoder.decode(prefix, { stream: true })
      if (text.trim().length >= maxChars) break
    }
    return text.trim().slice(0, maxChars) || '服务端未返回正文'
  } catch (error) {
    Log.tag('VelarModelAdapter').debug('读取 Velar embedding 失败响应正文失败', { error })
    return '服务端未返回可读正文'
  } finally {
    if (reader) {
      if (!completed) {
        void reader.cancel().catch((error: unknown) => {
          Log.tag('VelarModelAdapter').debug('关闭 Velar embedding 错误响应失败', { error })
        })
      }
      reader.releaseLock()
    }
  }
}

/** 用宿主注入的带账户认证 fetch 发一次 Velar embedding；失败时把服务端正文压进错误文案。 */
export async function postVelarEmbedding(
  runtimeFetch: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: unknown
): Promise<unknown> {
  const response = await runtimeFetch(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    throw new AppError(
      'NETWORK',
      `Velar embedding 请求失败（HTTP ${response.status}）：${await readResponseSummary(response)}`
    )
  }

  return response.json()
}
