import {
  isEmpty,
  isFiniteNumber,
  isFunction,
  isObject,
  isPresent,
  isString,
  isTrue,
  Log,
  optionalWhen,
} from '@velaros-ai/core'
import { TimerScope } from '@velaros-ai/core/utils/TimerScope'

import type { ModelProviderRetryDecision, ModelProviderRetryOptions } from '../types/model'
import type { ModelRetryErrorFacts } from '../types/requests'

import { ModelTuning } from './tuning'

/** 判成网络层瞬时故障的 errno 名单；这是规则数据，改名单和改规则一起审。 */
const NetworkErrorCodes = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'STREAM_READ_ERROR',
  'ERR_CONNECTION_ABORTED',
  'ERR_CONNECTION_CLOSED',
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_TIMED_OUT',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_NETWORK_CHANGED',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_PROXY_CONNECTION_FAILED',
  'ERR_TIMED_OUT',
  'ERR_TUNNEL_CONNECTION_FAILED',
])

/** HTTP 成功建立流后，供应商仍可用机器码报告暂时服务故障。 */
const ProviderErrorCodes = new Set([
  'SERVER_ERROR',
  'INTERNAL_SERVER_ERROR',
  'SERVICE_UNAVAILABLE',
  'OVERLOADED_ERROR',
])

/** 机器码比笼统的错误文案或 retryable 提示更精确，永久失败优先。 */
const PermanentErrorCodes = new Set([
  'INVALID_API_KEY',
  'AUTHENTICATION_ERROR',
  'INVALID_REQUEST_ERROR',
  'VALIDATION_FAILED',
  'CONTEXT_LENGTH_EXCEEDED',
  'MODEL_NOT_FOUND',
  'PERMISSION_DENIED',
  'INSUFFICIENT_QUOTA',
])

/** 一看就不该重试的失败：鉴权、入参、上下文超长、模型不存在。 */
const PermanentFailureMarkers = [
  'authentication',
  'context length',
  'context window',
  'invalid api key',
  'invalid request',
  'model not found',
  'permission denied',
  'unauthorized',
]

/** 只把能安全当成瞬时传输/服务端故障的失败判成可重试；判不出来就返回 null，交给调用方失败。 */
export function planProviderRetry(
  error: unknown,
  options: ModelProviderRetryOptions
): Nullable<ModelProviderRetryDecision> {
  const facts = collectErrorFacts(error)
  const lower = facts.messages.join(' ').toLowerCase()
  const gatewayUnavailable =
    facts.codes.has('AUTH_UNAVAILABLE') ||
    includesAny(lower, ['auth_unavailable', 'no auth available'])
  // 上游连接被重置时，网关可暂时挑不出账号。这和 API Key 无效是两种故障。
  const gatewayStreamReset =
    gatewayUnavailable &&
    facts.statuses.has(503) &&
    /\blast upstream error:.*\bstream error:\s*stream id \d+;\s*protocol_error\b/u.test(lower)
  if (
    (gatewayUnavailable &&
      (!gatewayStreamReset ||
        options.retryIndex > ModelTuning.retry.gatewayStreamResetMaxRetries)) ||
    isPermanentFailure(lower) ||
    [...facts.codes].some((code) => PermanentErrorCodes.has(code)) ||
    facts.codes.has('ABORT_ERR') ||
    [...facts.statuses].some(
      (status) => status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status)
    )
  )
    return null

  const rateLimited =
    facts.statuses.has(429) ||
    facts.codes.has('RATE_LIMIT_EXCEEDED') ||
    includesAny(lower, [
      'rate limit',
      'too many requests',
      'resource exhausted',
      'tpm (tokens per minute) limit',
    ])
  // 网关的心跳/保活帧被 SDK 当作补全响应解析时，会抛联合校验失败；这不是请求本身错了。
  const heartbeatPayload = isHeartbeatPayload(lower, facts.codes)
  const network =
    gatewayStreamReset ||
    heartbeatPayload ||
    [...facts.codes].some((code) => NetworkErrorCodes.has(code)) ||
    includesAny(lower, [
      'connection reset',
      'connection closed',
      'connection refused',
      'fetch failed',
      'network error',
      'socket hang up',
      'timed out',
      'timeout',
      'unexpected eof',
    ])
  const provider =
    [...facts.codes].some((code) => ProviderErrorCodes.has(code)) ||
    [...facts.statuses].some(
      (status) => status === 408 || status === 409 || status === 425 || status >= 500
    ) ||
    facts.retryable ||
    includesAny(lower, ['overloaded', 'provider unavailable', 'service unavailable'])
  if (!rateLimited && !network && !provider) return null

  const initialDelayMs = positive(options.initialDelayMs, ModelTuning.retry.initialDelayMs)
  const maxDelayMs = Math.max(
    initialDelayMs,
    positive(options.maxDelayMs, ModelTuning.retry.maxDelayMs)
  )
  const retryAfterMs = retryAfter(facts.headers, options.now ?? Date.now())
  const exponential = initialDelayMs * 2 ** Math.max(0, options.retryIndex - 1)
  const delayMs = Math.min(maxDelayMs, Math.max(exponential, retryAfterMs ?? 0))
  const kind = rateLimited ? 'rate-limit' : network ? 'network' : 'provider'
  const decision: ModelProviderRetryDecision = {
    kind,
    delayMs,
    // 校验失败的原文是整段 schema 诊断，对用户没有意义，换成可核对的说明。
    message: heartbeatPayload
      ? '服务商返回了心跳帧而不是响应，正在重试'
      : retryMessage(kind, facts.messages[0]),
  }
  if (
    !gatewayStreamReset &&
    !rateLimited &&
    [...facts.statuses].some((status) => status >= 500 && status < 600)
  ) {
    const maxRetries = ModelTuning.retry.serverMaxRetries
    return options.retryIndex > maxRetries ? null : { ...decision, maxRetries }
  }
  return gatewayStreamReset
    ? { ...decision, maxRetries: ModelTuning.retry.gatewayStreamResetMaxRetries }
    : decision
}

/** SDK 的流失败可能是嵌套数据而非 Error；只取错误文案，不把请求对象串进诊断。 */
export function providerErrorMessage(error: unknown): string {
  return collectErrorFacts(error).messages[0] ?? '供应商请求失败'
}

/** 等一次退避；等待期间被取消就把取消原因抛出去。 */
export async function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw abortError(signal)
  await TimerScope.sleep(delayMs, { label: 'ModelProviderRetry.wait', signal })
}

/** 沿 SDK 错误链与有界 JSON 响应体收集事实；请求对象不进入诊断。 */
function collectErrorFacts(root: unknown): ModelRetryErrorFacts {
  const facts: ModelRetryErrorFacts = {
    statuses: new Set(),
    codes: new Set(),
    messages: [],
    headers: {},
    retryable: false,
  }
  const queue: Array<{
    readonly value: unknown
    readonly depth: number
    readonly responseBody?: boolean
  }> = [{ value: root, depth: 0 }]
  const seen = new Set<unknown>()
  while (!isEmpty(queue)) {
    const item = queue.shift()!
    // 最多追四层：再深就不是这次失败的事实了，还会把循环引用拖成长链。
    if (item.depth > 4 || !isPresent(item.value) || seen.has(item.value)) continue
    seen.add(item.value)
    if (isString(item.value)) {
      collectMessage(facts, item.value)
      continue
    }
    if (!isObject(item.value)) continue
    const record = item.value
    for (const key of ['status', 'statusCode']) {
      const status = Number(Reflect.get(record, key))
      if (Number.isInteger(status) && status >= 100 && status <= 599) facts.statuses.add(status)
    }
    for (const key of ['code', 'type']) {
      const code = Reflect.get(record, key)
      if (isString(code)) facts.codes.add(code.toUpperCase())
    }
    if (Reflect.get(record, 'name') === 'AbortError') facts.codes.add('ABORT_ERR')
    if (isTrue(Reflect.get(record, 'isRetryable')) || isTrue(Reflect.get(record, 'retryable')))
      facts.retryable = true
    const message = Reflect.get(record, 'message')
    if (isString(message)) collectMessage(facts, message, item.responseBody)
    mergeHeaders(facts.headers, Reflect.get(record, 'headers'))
    mergeHeaders(facts.headers, Reflect.get(record, 'responseHeaders'))
    for (const key of ['cause', 'data', 'error', 'lastError', 'response']) {
      const value = Reflect.get(record, key)
      if (isPresent(value))
        queue.push({ value, depth: item.depth + 1, responseBody: item.responseBody })
    }
    const body = readErrorResponseBody(Reflect.get(record, 'responseBody'))
    if (isPresent(body)) queue.push({ value: body, depth: item.depth + 1, responseBody: true })
  }
  if (isEmpty(facts.messages)) collectMessage(facts, '供应商请求失败')
  return facts
}

/** 只读有界错误对象。部分网关会在 HTTP JSON 错误之后再附上一条 SSE 失败事件。 */
function readErrorResponseBody(value: unknown): unknown {
  if (!isString(value) || value.length > ModelTuning.retry.errorBodyChars) return undefined
  const responseFailed = /(?<=\})\s*event:[ \t]*response\.failed\r?\n[ \t]*data:/u.exec(value)
  try {
    const parsed: unknown = JSON.parse(
      responseFailed ? value.slice(0, responseFailed.index) : value
    )
    return optionalWhen(isObject, parsed)
  } catch {
    Log.tag('ModelProviderRetry').debug('供应商错误响应不是 JSON，继续按状态码与错误链判断')
    return undefined
  }
}

/** 把 Headers 实例或普通对象里的两个 retry-after 头收进同一张表。 */
function mergeHeaders(target: Record<string, string>, input: unknown): void {
  if (!isObject(input)) return
  const get = Reflect.get(input, 'get')
  if (isFunction(get)) {
    for (const name of ['retry-after-ms', 'retry-after']) {
      const value = Reflect.apply(get, input, [name])
      if (isString(value)) target[name] = value
    }
    return
  }
  for (const [name, value] of Object.entries(input)) {
    if (isString(value)) target[name.toLowerCase()] = value
  }
}

/** 服务端给的 retry-after：毫秒、秒、绝对时间三种写法都认。 */
function retryAfter(headers: Record<string, string>, now: number): Nullable<number> {
  const milliseconds = Number.parseFloat(headers['retry-after-ms'] ?? '')
  if (isFiniteNumber(milliseconds) && milliseconds >= 0) return milliseconds
  const value = headers['retry-after']
  if (!value) return null
  const seconds = Number.parseFloat(value)
  if (isFiniteNumber(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000)
  const at = Date.parse(value)
  return isFiniteNumber(at) && at > now ? at - now : null
}

/**
 * 服务商在流里插入的心跳帧（如 {@code {"type":"ping"}}）被当成补全响应时，SDK 会给出联合校验
 * 失败而不是 HTTP 错误。这类失败与请求内容无关，重试一次通常就能拿到真正的响应。
 */
function isHeartbeatPayload(message: string, codes: ReadonlySet<string>): boolean {
  // 响应体是一条只有 type 的 JSON 时，只会在机器码里留下 PING，正文里没有可读证据。
  if (['PING', 'HEARTBEAT', 'KEEPALIVE', 'KEEP_ALIVE'].some((code) => codes.has(code))) return true
  if (!includesAny(message, ['invalid_union', 'invalid input', 'expected array'])) return false
  return /"(?:type|event)"\s*:\s*"(?:ping|heartbeat|keep-?alive)"/u.test(message)
}

/** 这条失败文案是不是命中了「重试也没用」的名单。 */
function isPermanentFailure(message: string): boolean {
  return includesAny(message, PermanentFailureMarkers)
}

/** 给用户看的重试原因：优先用服务端原话，没有就按类别给一句中文兜底。 */
function retryMessage(kind: ModelProviderRetryDecision['kind'], message?: string): string {
  const compact = message?.replace(/\s+/gu, ' ').trim().slice(0, ModelTuning.retry.messageChars)
  if (compact) return compact
  if (kind === 'rate-limit') return '服务商限流，请稍后重试'
  if (kind === 'network') return '与服务商的连接被中断'
  return '服务商暂时不可用'
}

/** 保留原诊断；完整文案只有一个机器码时，也交给同一白名单分类，不从普通句子猜代码。 */
function collectMessage(facts: ModelRetryErrorFacts, value: string, prefer = false): void {
  const compact = value.replace(/\s+/gu, ' ').trim()
  if (compact && !facts.messages.includes(compact)) facts.messages.push(compact)
  // SDK 的笼统 HTTP 文案不能遮住服务端实际拒绝原因。
  const index = facts.messages.indexOf(compact)
  if (prefer && index > 0) facts.messages.unshift(...facts.messages.splice(index, 1))
  if (/^[a-z][a-z0-9_]*$/iu.test(compact)) facts.codes.add(compact.toUpperCase())
  const chromiumNetworkError = /\bnet::(ERR_[A-Z_]+)\b/u.exec(compact)?.[1]
  if (chromiumNetworkError) facts.codes.add(chromiumNetworkError)
}

/** 文本里有没有出现名单里的任意一条。 */
function includesAny(value: string, candidates: readonly string[]): boolean {
  return candidates.some((candidate) => value.includes(candidate))
}

/** 取一个正数，拿不到就用兜底值。 */
function positive(value: LooseOptional<number>, fallback: number): number {
  return isFiniteNumber(value) && value > 0 ? value : fallback
}

/** 取消原因本身是 Error 就原样抛，否则造一个标准的 AbortError。 */
function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('操作已取消', 'AbortError')
}
