import type { LanguageModelV3CallOptions, SharedV3ProviderOptions } from '@ai-sdk/provider'
import type { ModelMessage } from 'ai'

import { isArray, isPlainObject, isString } from '@velaros-ai/core'
import type { ModelHistoryMessage } from '@velaros-ai/kernel'

import type { PromptCacheWireOptions } from '../../types/adapters'

/** SDK 消息保留原始内容与顺序，模型层的自动缓存不需要逐块打标。 */
export function promptCacheMessages(messages: readonly ModelHistoryMessage[]): ModelMessage[] {
  return messages.map(({ cacheBreakpoint: _boundary, ...source }) => {
    if (source.role === 'user') {
      const { toolResult: _toolResult, ...user } = source
      return user
    }
    return { role: source.role, content: source.content }
  })
}

/** 会话键在出线前由适配器选择相应字段。 */
export function withPromptCacheKey(
  providerOptions: Optional<SharedV3ProviderOptions>,
  cacheKey: Optional<string>
): Optional<SharedV3ProviderOptions> {
  if (!cacheKey) return providerOptions
  return { ...providerOptions, velaros: { promptCacheKey: cacheKey } }
}

/** 缓存字段随协议出线，旧块级选项不会重写历史正文。 */
export function applyPromptCacheCallOptions(
  options: LanguageModelV3CallOptions,
  wire: PromptCacheWireOptions
): LanguageModelV3CallOptions {
  const internal = options.providerOptions?.velaros?.promptCacheKey
  const providerOptions = { ...stripCacheOptions(options.providerOptions) }
  if (wire.sessionKey && isString(internal) && internal.trim()) {
    providerOptions.openai = { promptCacheKey: internal.trim(), ...providerOptions.openai }
  }
  if (wire.automaticCache) {
    const anthropic = providerOptions.anthropic
    providerOptions.anthropic = {
      ...anthropic,
      cacheControl: anthropic?.cacheControl ?? { type: 'ephemeral' },
    }
  }
  return {
    ...options,
    providerOptions,
    prompt: options.prompt.map((message) => {
      const next = cleanOptions(message)
      if (next.role === 'system') return next
      return {
        ...next,
        content: next.content.map((part) => {
          const clean = cleanOptions(part)
          if (clean.type !== 'tool-result') return clean
          const output = cleanOptions(clean.output)
          if (output.type !== 'content' || !isArray(output.value)) return { ...clean, output }
          return { ...clean, output: { ...output, value: output.value.map(cleanOptions) } }
        }),
      } as typeof next
    }),
    tools: options.tools?.map(cleanOptions),
  }
}

/** 块级字段只需修改带供应商选项的节点。 */
function cleanOptions<T extends object>(value: T): T {
  if (!('providerOptions' in value)) return value
  const options = value.providerOptions as SharedV3ProviderOptions | undefined
  const cleaned = stripCacheOptions(options, true)
  return cleaned === options ? value : { ...value, providerOptions: cleaned }
}

/** 去掉显式缓存和内部会话字段，保留其余 SDK 选项。 */
function stripCacheOptions(
  source: SharedV3ProviderOptions | undefined,
  block = false
): SharedV3ProviderOptions | undefined {
  if (!source) return source
  const { velaros, openai, anthropic, google } = source
  const mode = openai?.promptCacheOptions
  const openAiExplicit = openai && 'promptCacheBreakpoint' in openai
  const explicitOnly = isPlainObject(mode) && mode.mode === 'explicit'
  const anthropicExplicit =
    block && anthropic && ('cacheControl' in anthropic || 'cache_control' in anthropic)
  if (!velaros && !openAiExplicit && !explicitOnly && !anthropicExplicit && !google?.cachedContent)
    return source
  const result = { ...source }
  delete result.velaros
  if (openai && (openAiExplicit || explicitOnly)) {
    const clean = { ...openai }
    delete clean.promptCacheBreakpoint
    if (explicitOnly) {
      const { mode: _explicit, ...automatic } = mode
      clean.promptCacheOptions = automatic
    }
    result.openai = clean
  }
  if (anthropic && anthropicExplicit) {
    const clean = { ...anthropic }
    delete clean.cacheControl
    delete clean.cache_control
    result.anthropic = clean
  }
  if (google?.cachedContent) {
    const clean = { ...google }
    delete clean.cachedContent
    result.google = clean
  }
  return result
}
