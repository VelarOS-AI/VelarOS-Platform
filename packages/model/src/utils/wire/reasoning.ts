import { APICallError } from '@ai-sdk/provider'

import { isArray, isFiniteNumber, isNumber, isPlainObject, isString, Log } from '@velaros-ai/core'

import { DefaultReasoningLevel, ReasoningLevels } from '../../contract/constants'
import type { ReasoningWireFormat } from '../../types/adapters'
import type { ReasoningLevel } from '../../types/model'
import { ModelTuning } from '../tuning'
import { readProviderErrorBody } from './fetch-shims'

/**
 * 是否拿到了可按比例换算的输出预算。
 *
 * 判据：缺席、`NaN`/`Infinity` 与 **0** 都必须走各档常量兜底——0 直接按比例算会得出
 * 0 budget，等于悄悄关掉 reasoning（§2.4 失败方向）。负数**刻意仍走比例路径**：
 * 结果被下游预算下限兜住，本批不改既有行为。
 */
function hasUsableOutputBudget(maxOutputTokens?: number): maxOutputTokens is number {
  return isFiniteNumber(maxOutputTokens) && maxOutputTokens !== 0
}

/** 思考参数被拒时报错里会提到的字样。 */
const ReasoningRejectionPattern = /reason|effort|think|budget/i

/** 输入状态、签名和上下文策略错误不能靠降低思考档位修复。 */
const ReasoningStateRejectionPattern =
  /encrypt|decrypt|signature|reasoning[_. ]context|reasoning.{0,80}item|item.{0,80}reasoning|"param"\s*:\s*"input(?:[.["])/i

/** 区分拒绝某个档位与完全不接受思考字段。 */
function reasoningRejection(text: string): 'level' | 'field' | null {
  if (!ReasoningRejectionPattern.test(text) || ReasoningStateRejectionPattern.test(text))
    return null
  const unsupportedField =
    /"(?:unsupported|unknown)_(?:parameter|argument)"|(?:reasoning(?:_effort)?|thinking)(?: parameter| field)? is (?:not supported|unsupported)|(?:parameter|argument|field) (?:not supported|unsupported)[^:]*:\s*(?:reasoning|thinking)|(?:unknown|unrecognized) (?:parameter|argument|field)/iu
  if (/(?:unsupported_value|does not support ['"]|^effort:\s*['"])/iu.test(text)) return 'level'
  return unsupportedField.test(text) ? 'field' : 'level'
}

/** 只在 SDK 的 400 / 422 响应中识别思考参数拒绝。 */
export function readReasoningRejection(error: unknown): 'level' | 'field' | null {
  if (!APICallError.isInstance(error) || ![400, 422].includes(error.statusCode ?? 0)) return null
  return reasoningRejection(`${error.message} ${error.responseBody ?? ''}`)
}

/** 读完错误正文才决定是否退档，其他响应仍交给调用方。 */
export async function readReasoningResponseRejection(
  response: Response,
  signal?: AbortSignal
): Promise<'level' | 'field' | null> {
  if (![400, 422].includes(response.status)) return null
  try {
    const rejection = reasoningRejection(await readProviderErrorBody(response.clone(), signal))
    if (rejection) {
      void response.body?.cancel().catch((error: unknown) => {
        Log.tag('AiSdkModelDriver').debug('关闭退档前的错误响应失败', { error })
      })
    }
    return rejection
  } catch (error) {
    Log.tag('AiSdkModelDriver').debug('读取被拒响应正文失败，按不是思考参数被拒处理', { error })
    return null
  }
}

/** 把用户档位限制到当前协议声明的最高档。 */
export function fitReasoningLevel(level: ReasoningLevel, ceiling: ReasoningLevel): ReasoningLevel {
  return ReasoningLevels.indexOf(level) > ReasoningLevels.indexOf(ceiling) ? ceiling : level
}

/**
 * 按数字预算发的型号这一档的 thinking budget：拿不到本次输出上限时用这一档的常量，拿得到就按比例换算，
 * 再钳到这一档的上限与 `budgetMin` 之间。
 *
 * 各档的比例与上限逐档递增，高一档的预算不会比低一档少。比例都小于 1，预算严格小于输出上限（Anthropic
 * `budget_tokens < max_tokens` 的硬约束）；最高一档的上限 24 000 低于两家的 thinking budget 合法上限
 * （Gemini 2.5 Flash 24 576 / Pro 32 768，Claude 一系被匹配到的最小输出上限 32 000）。
 */
export function resolveReasoningBudget(
  maxOutputTokens: Optional<number>,
  level: ReasoningLevel
): number {
  const budget = ModelTuning.reasoning.budgets[level]
  if (!hasUsableOutputBudget(maxOutputTokens)) return budget.fallback

  return Math.max(
    ModelTuning.reasoning.budgetMin,
    Math.min(budget.cap, Math.floor(maxOutputTokens * budget.ratio))
  )
}

/**
 * OpenRouter 与 Velar 路由层的 reasoning 参数：只发 effort（OpenRouter 的 effort 与 max_tokens 只能二选一），
 * 按连接协议的上限退档。调用方已经写了 effort 或 max_tokens 的，一律原样保留，不覆盖显式意图。
 */
export function mergeOpenRouterReasoning(
  existing: unknown,
  level: ReasoningLevel,
  ceiling: ReasoningLevel = 'max'
): Record<string, unknown> {
  const base = isPlainObject(existing) ? existing : {}
  if (isString(base.effort) || isNumber(base.max_tokens)) return base

  return { ...base, effort: fitReasoningLevel(level, ceiling) }
}

/** 把档位翻译成该协议接受的配置。 */
export function createReasoningProviderOptions(
  format: ReasoningWireFormat,
  level: ReasoningLevel = DefaultReasoningLevel,
  maxOutputTokens?: number
): Record<string, unknown> {
  switch (format) {
    case 'responses-effort':
      return { openai: { reasoningEffort: level, reasoningSummary: 'auto', forceReasoning: true } }
    case 'messages-adaptive':
      return {
        anthropic: {
          sendReasoning: true,
          thinking: { type: 'adaptive', display: 'summarized' },
          effort: level,
        },
      }
    case 'messages-budget':
      return {
        anthropic: {
          sendReasoning: true,
          thinking: {
            type: 'enabled',
            budgetTokens: resolveReasoningBudget(maxOutputTokens, level),
          },
        },
      }
    case 'content-budget':
      return {
        google: {
          thinkingConfig: {
            includeThoughts: true,
            thinkingBudget: resolveReasoningBudget(maxOutputTokens, level),
          },
        },
      }
    case 'content-level':
      return {
        google: {
          thinkingConfig: {
            includeThoughts: true,
            thinkingLevel: fitReasoningLevel(level, 'high'),
          },
        },
      }
  }
}

/** 只有明确针对思考表示的拒绝才尝试同协议的另一种表示。 */
export function isReasoningFormatRejection(error: unknown): boolean {
  if (!APICallError.isInstance(error) || !readReasoningRejection(error)) return false
  const text = error.responseBody ?? error.message
  return (
    /thinking[._ ]?type|thinking[_ ]?budget|thinking[_ ]?level|\badaptive\b/iu.test(text) &&
    /unsupported|not support|invalid|unrecognized|unknown|only accepts/iu.test(text)
  )
}

/** 两层选项合并：同名的厂商命名空间做浅合并，别的直接覆盖。 */
export function mergeProviderOptions(
  existing: Optional<Record<string, unknown>>,
  next: Record<string, unknown>
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...(existing ?? {}) }

  Object.entries(next).forEach(([key, value]) => {
    const current = merged[key]
    merged[key] =
      isPlainObject(current) && isPlainObject(value)
        ? { ...current, ...(value as Record<string, unknown>) }
        : value
  })

  return merged
}

/**
 * 把这一轮的思考力度注进 Velar 路由的请求体（没给按 `DefaultReasoningLevel`）；注不进去就保留原请求，
 * 宁可这一轮不带 reasoning。
 */
export function injectVelarThinkingRouting(
  init: Parameters<typeof fetch>[1],
  reasoningLevel?: LooseOptional<ReasoningLevel>
): Parameters<typeof fetch>[1] {
  if (!isString(init?.body)) return init

  try {
    const body = JSON.parse(init.body)
    if (!isPlainObject(body)) return init

    return {
      ...init,
      body: JSON.stringify({
        ...body,
        reasoning: mergeOpenRouterReasoning(
          body.reasoning,
          reasoningLevel ?? DefaultReasoningLevel,
          'high'
        ),
      }),
    }
  } catch (error) {
    // 注入失败一律保留原始请求体：宁可这一轮不带 reasoning，也不能让路由参数把请求打坏（§2.4）。
    Log.tag('VelarModelAdapter').debug('注入 Velar reasoning 路由失败，保留原始请求体', { error })
    return init
  }
}

/**
 * Chat Completions 流式分块里的思考增量；不是这种分块或这一块没有思考时返回空串。
 *
 * `@ai-sdk/openai` 的 chat 模型不解析思考字段，走 Chat Completions 的通道（兼容网关、DeepSeek、
 * OpenRouter、Velar）只能从原始分块里取：DeepSeek 与多数兼容网关写 `reasoning_content`，OpenRouter
 * 写 `reasoning`。Responses、Anthropic、Google 的原始事件没有 `choices`，它们的思考由 SDK 解析成
 * 思考分片，不走这里。
 */
export function readChatCompletionReasoning(chunk: unknown): string {
  if (!isPlainObject(chunk) || !isArray(chunk.choices)) return ''
  const [choice] = chunk.choices
  const delta = isPlainObject(choice) ? choice.delta : undefined
  if (!isPlainObject(delta)) return ''
  const text = isString(delta.reasoning_content) ? delta.reasoning_content : delta.reasoning
  return isString(text) ? text : ''
}
