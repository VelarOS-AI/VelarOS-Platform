import { isString } from '@velaros-ai/core'
import { BriefLimits } from './tuning.js'
/** 引用局部去标识。凭据或不明长串仍丢弃整个字段，避免把值和标签拆开。 */
export function briefText(value: unknown, limit: number = BriefLimits.factChars) {
  if (!isString(value)) return ''
  const text = value
    .replace(/(["'])(?:\/(?:Users|home)\/|[a-z]:\\)[^\r\n"']+\1/giu, '…')
    .replace(/https?:\/\/[^\s<>"'，。；]+/giu, '…')
    .replace(/(?:\/(?:Users|home)\/|[a-z]:\\)[^\s<>"'，。；]+/giu, '…')
    .replace(/\b(?:[a-f0-9]{40}|[a-f0-9]{64})\b/giu, '…')
  if (!text.replace(/[\s…]/gu, '')) return ''
  // 仅放行明确的计量短语，独立 token、赋值与 access_token 等仍视为凭据。
  const check = text.replace(
    /(?<![a-z0-9_-])tokens?\s*(?:用量|消耗|开销|数量|计费|成本|统计|\b(?:usage|count|cost)\b)/giu,
    ''
  )
  if (
    /https?:|密码|密钥|令牌|凭据|口令|验证码|私钥|secret|password|passwd|token|bearer|api[-_ ]?key|[a-z0-9_-]{24}|\/(?:Users|home)\/|[a-z]:\\/iu.test(
      check
    )
  )
    return ''
  return text.replace(/\s+/gu, ' ').trim().slice(0, limit)
}
