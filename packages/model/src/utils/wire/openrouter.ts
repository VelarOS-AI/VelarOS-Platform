import { isArray, isBlank, isEmpty, isPlainObject, isString } from '@velaros-ai/core'

import {
  DefaultReasoningLevel,
  OpenRouterAutoModelId,
  OpenRouterFreeModelId,
} from '../../contract/constants.js'
import type { OpenAIModelFetch, OpenAIModelFetchInit } from '../../types/adapters'
import type {
  ModelRequestOptions,
  OpenRouterProviderRoutingPreferences,
  ReasoningLevel,
} from '../../types/model'
import type { OpenRouterRequestRouting } from '../../types/providers'

import { mergeJsonRequestBody, withOptionalWireField } from './fetch-shims'
import { mergeOpenRouterReasoning } from './reasoning'

/** 过滤空模型、auto/free 两个特殊模型并去重，剩下的才是 auto-router 的白名单。 */
export function normalizeOpenRouterAllowedModels(models: string[]): string[] {
  const seen = new Set<string>()
  const normalized: string[] = []

  models.forEach((model) => {
    const trimmed = model.trim()
    if (
      isBlank(trimmed) ||
      trimmed === OpenRouterAutoModelId ||
      trimmed === OpenRouterFreeModelId ||
      seen.has(trimmed)
    )
      return

    seen.add(trimmed)
    normalized.push(trimmed)
  })

  return normalized
}

/** 合并 OpenRouter auto-router 插件，并移除旧的 auto-router 避免重复。 */
export function mergeOpenRouterAutoRouterPlugin(
  plugins: unknown,
  allowedModels: string[]
): Array<Record<string, unknown>> {
  const existingPlugins = isArray(plugins)
    ? plugins.filter(
        (plugin): plugin is Record<string, unknown> =>
          isPlainObject(plugin) && plugin.id !== 'auto-router'
      )
    : []

  return [
    ...existingPlugins,
    {
      id: 'auto-router',
      allowed_models: allowedModels,
    },
  ]
}

/** 合并 OpenRouter provider 偏好；调用方给的字段覆盖请求体里已有的同名字段。 */
export function mergeOpenRouterProviderPreferences(
  provider: unknown,
  providerPreferences: OpenRouterProviderRoutingPreferences
): Record<string, unknown> {
  const existingProvider = isPlainObject(provider) ? provider : {}

  return {
    ...existingProvider,
    ...providerPreferences,
  }
}

/** auto 模型加上非空白名单时才注入 auto-router 插件。 */
export function shouldInjectAutoRouterPlugin(model: string, allowedModels: string[]): boolean {
  return model === OpenRouterAutoModelId && !isEmpty(allowedModels)
}

/** 把一次调用的 OpenRouter 选项归一成路由配置：调试免费模型优先，其余按模型与白名单算。 */
export function normalizeOpenRouterRouting(
  modelId: string,
  options: Optional<ModelRequestOptions>,
  reasoning: { reasoningLevel?: LooseOptional<ReasoningLevel> }
): OpenRouterRequestRouting {
  const routing = options?.openRouter
  const useFreeModelsForDebug = !!routing?.useFreeModelsForDebug

  if (useFreeModelsForDebug)
    return {
      model: OpenRouterFreeModelId,
      allowedModels: [],
      useFreeModelsForDebug,
      reasoningLevel: reasoning.reasoningLevel,
    }

  return {
    model: modelId.trim() || OpenRouterAutoModelId,
    allowedModels: normalizeOpenRouterAllowedModels(routing?.allowedModels ?? []),
    providerPreferences: routing?.providerPreferences,
    useFreeModelsForDebug,
    reasoningLevel: reasoning.reasoningLevel,
  }
}

/**
 * OpenRouter 支持或可能自动路由到 reasoning 模型时才注入思考力度（没给按 `DefaultReasoningLevel`）。
 *
 * off 档同样要注入：`reasoning: { enabled: false, exclude: true }` 是 OpenRouter 的关闭写法，不发它等于
 * 把开关交还给上游模型的默认值（新一代模型默认思考），用户选的"关"就不生效。
 */
export function shouldInjectOpenRouterReasoning(routing: OpenRouterRequestRouting): boolean {
  return !routing.useFreeModelsForDebug
}

/**
 * 向 OpenRouter 请求体注入路由参数：auto 模型加 allowedModels 注入 auto-router 插件，
 * providerPreferences 合并进 body.provider，推理力度合并进 body.reasoning；三样都不用注入时原样放行。
 */
export function injectOpenRouterRouting(
  init: Optional<OpenAIModelFetchInit>,
  routing: OpenRouterRequestRouting
): Optional<OpenAIModelFetchInit> {
  const injectAutoRouter = shouldInjectAutoRouterPlugin(routing.model, routing.allowedModels)
  const injectPreferences = !!routing.providerPreferences
  const reasoningLevel = shouldInjectOpenRouterReasoning(routing)
    ? (routing.reasoningLevel ?? DefaultReasoningLevel)
    : null

  return mergeJsonRequestBody(init, (body) => {
    const { prompt_cache_key: sessionKey, ...nextBody } = body
    nextBody.cache_control ??= { type: 'ephemeral' }
    if (!nextBody.session_id && isString(sessionKey)) nextBody.session_id = sessionKey

    if (injectAutoRouter) {
      nextBody.plugins = mergeOpenRouterAutoRouterPlugin(body.plugins, routing.allowedModels)
    }

    if (routing.providerPreferences) {
      nextBody.provider = mergeOpenRouterProviderPreferences(
        body.provider,
        routing.providerPreferences
      )
    }

    if (reasoningLevel) {
      nextBody.reasoning = mergeOpenRouterReasoning(body.reasoning, reasoningLevel, 'xhigh')
    }

    return nextBody
  })
}

/** 造一个会把这次 routing 注进请求体的 fetch，交给 AI SDK 的 OpenRouter 客户端用。 */
export function createOpenRouterFetch(
  routing: OpenRouterRequestRouting,
  fetch: OpenAIModelFetch = (input, init) => globalThis.fetch(input, init)
): OpenAIModelFetch {
  const send = withOptionalWireField(
    'cache_control',
    withOptionalWireField('session_id', withOptionalWireField('reasoning', fetch))
  )
  return async (input, init) => send(input, injectOpenRouterRouting(init, routing) || undefined)
}
