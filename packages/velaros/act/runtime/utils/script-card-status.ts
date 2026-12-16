import type { ActExecutionSummary, ActInvocationSummary } from '../types/trace.js'

/**
 * 一张脚本卡的终态：执行摘要没给结论时，用这一段的调用回执补出来。
 *
 * 两个宿主的卡片必须按同一优先级收敛，否则同一段执行在 Desktop 与 Workbench 里
 * 会显示成不同状态。摘要明确给出状态时以它为准，不拿调用去覆盖。
 */
export function scriptCardStatus(
  summary: Pick<ActExecutionSummary, 'status' | 'failure'>,
  calls: readonly Pick<ActInvocationSummary, 'status'>[]
): Exclude<ActExecutionSummary['status'], 'unknown'> {
  if (summary.status !== 'unknown') return summary.status
  if (summary.failure || calls.some((call) => call.status === 'failed')) return 'failed'
  if (calls.some((call) => call.status === 'cancelled' || call.status === 'pending'))
    return 'cancelled'
  return 'succeeded'
}
