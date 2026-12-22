import type { ContextStorage } from '@velaros-ai/context'
import type { RoutingHistory, RoutingObservation, ToolAdvisorRun } from '../types/tool-advisor.js'
import type { TaskRoutingEvaluation } from '../types/trace.js'
import type { ToolOperationUsage } from '../types/tool-usage.js'
import { SystemPackageSpecifier } from '../../system/contract/constants.js'
import { ActRuntimeTuning } from './tuning.js'

/** 只读当前组最新的一条审计，不扫描会话或解析模型。重置之前的样本不再使用。 */
export async function routingHistory(
  storage: ContextStorage,
  session: string,
  title: string
): Promise<RoutingHistory> {
  const snapshot = await storage.selectSnapshot(session, [
    { title: 'search:history-reset', latest: true },
    { kind: 'audit', title, latest: true },
  ])
  const last = snapshot?.records.find((r) => r.title === title)
  const reset = snapshot?.records.find((r) => r.title === 'search:history-reset')
  if (last && last.sequence > (reset?.sequence ?? 0)) {
    const raw = await storage.get(session, last.objectId)
    if (raw) {
      const data: RoutingHistory = JSON.parse(raw).history
      if (
        data &&
        Array.isArray(data.samples) &&
        data.samples.length <= ActRuntimeTuning.routingSamples &&
        data.samples.every((s) => s === 'direct' || s === 'costly' || s === 'miss') &&
        Number.isSafeInteger(data.skips) &&
        data.skips >= 0 &&
        data.skips <= ActRuntimeTuning.routingSkips &&
        Number.isSafeInteger(data.retryAt) &&
        Number.isSafeInteger(data.cooldownUntil)
      )
        return data
    }
  }
  return { samples: [], skips: 0, retryAt: 0, cooldownUntil: 0 }
}

/** 先满足故障冷却，再按机会数或墙钟较早者恢复。缓存命中在此之前处理。 */
export function routingDecision(
  history: RoutingHistory,
  now: number
): TaskRoutingEvaluation['decision'] {
  if (history.cooldownUntil > now) return 'cooldown'
  if (!history.retryAt) return 'classify'
  return history.skips > 0 && history.retryAt > now ? 'backoff' : 'probe'
}

/** 以被接纳的动态尾部为准，只有实际送出的建议可归因。 */
export function deliveredAdvice(
  run: ToolAdvisorRun,
  routes: readonly { module: string; operation: string }[] | undefined
) {
  const obs = run.observation
  if (!obs || !run.advice || obs.redirected) return
  for (const { module, operation } of routes ?? []) {
    if (!run.advice.operations.some((o) => o.module === module && o.operation === operation))
      continue
    const key = JSON.stringify([module, operation])
    if (!obs.operations.has(key)) obs.operations.set(key, { succeeded: false })
  }
}

/** 只使用已交付后才启动的脚本，不把并行的旧任务、目录命中或模型文字当作成功。 */
export function routingExecution(
  obs: RoutingObservation,
  eligible: { order: number; keys: ReadonlySet<string> },
  rows: readonly ToolOperationUsage[]
) {
  if (obs.redirected) return
  for (const row of rows) {
    if (
      (row.module === SystemPackageSpecifier &&
        /^modules\.(?:list|describe|search)$/u.test(row.operation)) ||
      (row.module === 'velaros:features' &&
        (row.operation === 'list' || row.operation === 'search'))
    )
      obs.discoveryCalls += row.calls
    if (!row.calls) continue
    const key = JSON.stringify([row.module, row.operation])
    const match = obs.operations.get(key)
    if (!match || !eligible.keys.has(key)) continue
    // 并行程序可能倒序收束，首次结果仍按启动顺序取。
    if (match.order === undefined || eligible.order < match.order) {
      match.first = row.first
      match.order = eligible.order
    }
    if (row.succeeded) match.succeeded = true
  }
}

/** 不按定价猜测节省量。目录补查、慢响应和较重的辅助消耗降低收益等级。 */
export function evaluateRouting(obs: RoutingObservation, completed: boolean, now: number) {
  const { history, receipt, decision } = obs
  const { samples } = history
  const operations = [...obs.operations.values()]
  const used = operations.filter((o) => o.first).length
  const succeeded = operations.filter((o) => o.succeeded).length
  const firstSucceeded = operations.filter((o) => o.first === 'succeeded').length
  const usage = receipt?.usage
  const routingTokens =
    usage &&
    usage.inputTokens !== null &&
    usage.cacheReadTokens !== null &&
    usage.outputTokens !== null
      ? usage.inputTokens - usage.cacheReadTokens + usage.outputTokens
      : null
  const priorSamples = samples.length
  const priorDirect = samples.filter((v) => v === 'direct').length
  let result: TaskRoutingEvaluation['result'] = 'inconclusive'
  const failed =
    receipt?.routing === 'invalid' ||
    receipt?.routing === 'failed' ||
    receipt?.routing === 'timeout'
  if (failed) history.cooldownUntil = now + ActRuntimeTuning.backgroundCooldownMs
  if (completed && !obs.redirected) {
    if (decision === 'backoff') history.skips = Math.max(0, history.skips - 1)
    if (failed || receipt?.routing === 'abstained') result = 'miss'
    else if (
      operations.length &&
      !operations.some((o) => o.first === 'pending' || o.first === 'cancelled')
    ) {
      if (!succeeded) result = 'miss'
      else if (
        firstSucceeded < operations.length ||
        obs.discoveryCalls ||
        obs.waitMs >= obs.timeoutMs * 0.75 ||
        (routingTokens !== null && obs.firstWorkTokens && routingTokens * 4 >= obs.firstWorkTokens)
      )
        result = 'costly'
      else result = 'direct'
    }
  }
  // 只从已派发、任务完整且可归因的机会学习。命中与跳过都不充当有收益的付费样本。
  if (
    receipt &&
    obs.title !== 'routing:evaluation:fixed' &&
    result !== 'inconclusive' &&
    (decision === 'classify' || decision === 'probe')
  ) {
    if (decision === 'probe' && result === 'direct') samples.length = 0
    samples.push(result)
    if (samples.length > ActRuntimeTuning.routingSamples) samples.shift()
    const poor =
      samples.length >= ActRuntimeTuning.routingWarmup &&
      (samples.filter((s) => s === 'miss').length * 2 > samples.length ||
        !samples.includes('direct'))
    if (poor || (decision === 'probe' && result !== 'direct')) {
      history.skips = ActRuntimeTuning.routingSkips
      history.retryAt = now + ActRuntimeTuning.routingProbeMs
    } else {
      history.skips = 0
      history.retryAt = 0
    }
  }
  const evaluation: TaskRoutingEvaluation = {
    decision,
    requestId: receipt?.requestId ?? null,
    priorSamples,
    priorDirect,
    delivered: operations.length,
    used,
    succeeded,
    firstSucceeded,
    discoveryCalls: obs.discoveryCalls,
    completed,
    firstWorkTokens: obs.firstWorkTokens ?? null,
    routingTokens,
    waitMs: obs.waitMs,
    result,
    remainingSkips: history.skips,
  }
  return { taskId: obs.taskId, evaluation, history }
}
