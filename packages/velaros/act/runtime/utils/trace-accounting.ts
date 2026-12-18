import { isFiniteNumber, isNull, isPlainObject, isString, optionalWhen } from '@velaros-ai/core'

import type { ActModelAccounting, ActTurnTrace, ActTracePage } from '../types/trace.js'

/** 协议接受、拒绝和计数分别解释；没有当前活跃租约时，缺失响应只说明未知。 */
export function modelAccounting(response: unknown, inflight: boolean): ActModelAccounting {
  const decoded = optionalWhen(isPlainObject, response)
  const settled = decoded?.status === 'accepted' || decoded?.status === 'rejected'
  const usage = isPlainObject(decoded?.usage) ? decoded.usage : undefined
  const inputTokens = tokenCount(usage?.inputTokens)
  const outputTokens = tokenCount(usage?.outputTokens)
  const cacheRead = tokenCount(usage?.cacheReadTokens)
  const cacheWrite = tokenCount(usage?.cacheWriteTokens)
  const cachesValid = !isNull(inputTokens) && (cacheRead ?? 0) + (cacheWrite ?? 0) <= inputTokens
  const finish = isPlainObject(decoded?.finish) ? decoded.finish : undefined
  const error = isPlainObject(decoded?.error) ? decoded.error : undefined
  return {
    status: settled ? 'settled' : inflight ? 'inflight' : 'unknown',
    outcome: settled ? (decoded.status as 'accepted' | 'rejected') : null,
    finishReason: finish?.reason === 'stop' || finish?.reason === 'length' ? finish.reason : null,
    error: error
      ? {
          code: isString(error.code) ? error.code : null,
          message: isString(error.message) ? error.message : null,
        }
      : null,
    usage: {
      coverage:
        !isNull(inputTokens) && !isNull(outputTokens) ? 'known' : inflight ? 'inflight' : 'unknown',
      inputTokens,
      outputTokens,
      cacheReadTokens: cachesValid ? cacheRead : null,
      cacheWriteTokens: cachesValid ? cacheWrite : null,
    },
  }
}

/** 只按草稿身份合并本页同一运行的修复；重复读 trace 不累计。混合请求不能把整轮用量都算给修复。 */
export function programAccounting(
  turns: readonly ActTurnTrace[]
): ActTracePage['accounting']['programs'] {
  let initial = 0
  let syntaxErrors = 0
  let automatic = 0
  let retries = 0
  let passed = 0
  let repairTokens: Nullable<number> = 0
  let visible = 0
  let failures = 0
  const replaced = new Set<string>()
  for (const turn of turns) {
    const repairs = turn.executions.filter(
      (item) => item.preflight?.retryOf && item.failure?.code !== 'CANCELLED'
    )
    if (!repairs.length) continue
    const { inputTokens, outputTokens } = turn.modelAccounting.usage
    if (
      isNull(inputTokens) ||
      isNull(outputTokens) ||
      repairs.length !== turn.executions.length ||
      turn.observation.registration
    )
      repairTokens = null
    else if (!isNull(repairTokens)) repairTokens += inputTokens + outputTokens
    for (const item of repairs) replaced.add(`${turn.runId}:${item.preflight!.retryOf}`)
  }
  for (const turn of turns)
    for (const item of turn.executions) {
      const info = item.preflight
      if (!info || item.status === 'cancelled' || item.failure?.code === 'CANCELLED') continue
      if (info.retryOf) {
        retries++
        if (!info.draftRef) passed++
      } else {
        initial++
        if (info.syntaxError) syntaxErrors++
        if (info.applied) automatic++
      }
      if (info.draftRef && replaced.has(`${turn.runId}:${info.draftRef}`)) continue
      if (item.status !== 'succeeded' && item.status !== 'failed') continue
      visible++
      if (item.status === 'failed') failures++
    }
  return {
    initial,
    syntaxErrors,
    initialSyntaxErrorRate: initial ? syntaxErrors / initial : null,
    automatic,
    retries,
    localRepairSuccessRate:
      automatic + retries ? (automatic + passed) / (automatic + retries) : null,
    repairTokens,
    visible,
    failures,
    visibleFailureRate: visible ? failures / visible : null,
  }
}

/** token 必须是实际报告的非负整数，缺失保持 null。 */
function tokenCount(value: unknown): Nullable<number> {
  return isFiniteNumber(value) && Number.isSafeInteger(value) && value >= 0 ? value : null
}
