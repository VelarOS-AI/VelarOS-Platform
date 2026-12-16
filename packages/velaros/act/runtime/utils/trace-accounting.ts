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

/**
 * 跨页统计账本：先按运行与回合身份合并，再统一计算指标。
 *
 * 分页读 trace 时，同一运行的首轮与修复轮可能落在不同页；逐页相加会把同一份初稿算两次，
 * 也会让百分比失去分母含义。账本只保留最新一次读到的回合快照，不累加计数。
 */
export class ProgramAccountingLedger {
  private readonly turns = new Map<string, ActTurnTrace>()

  /** 合并一页回合；同一回合重复读到时以最新快照为准。 */
  public add(turns: readonly ActTurnTrace[]): void {
    for (const turn of turns) this.turns.set(`${turn.runId}:${turn.turnId}`, turn)
  }

  public get size(): number {
    return this.turns.size
  }

  /** 当前累计范围和逐页计算同一口径，百分比不会因翻页被放大。 */
  public snapshot(): ActTracePage['accounting']['programs'] {
    return programAccounting([...this.turns.values()])
  }
}

/** token 必须是实际报告的非负整数，缺失保持 null。 */
function tokenCount(value: unknown): Nullable<number> {
  return isFiniteNumber(value) && Number.isSafeInteger(value) && value >= 0 ? value : null
}
