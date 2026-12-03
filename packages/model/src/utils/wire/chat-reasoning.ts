import type { ChatReasoningFormat, ReasoningLevel } from '../../types/model'

import { fitReasoningLevel, resolveReasoningBudget } from './reasoning'

/** Chat 兼容端点的思考字段由连接协议确定。 */
export function chatReasoningFields(
  format: ChatReasoningFormat,
  level: ReasoningLevel,
  maxOutputTokens?: number
): Nullable<Record<string, unknown>> {
  switch (format) {
    case 'budget':
      return {
        enable_thinking: true,
        thinking_budget: resolveReasoningBudget(maxOutputTokens, level),
      }
    case 'two-level-effort':
      return ['low', 'medium'].includes(level)
        ? null
        : { reasoning_effort: level === 'high' ? 'high' : 'max' }
    case 'effort':
      return { reasoning_effort: fitReasoningLevel(level, 'xhigh') }
    case 'none':
      return null
  }
}
