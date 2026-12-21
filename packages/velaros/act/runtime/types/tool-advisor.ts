import type { TaskModelReceipt, TaskRoutingEvaluation } from './trace.js'
import type { WorkflowOperation } from './inventory.js'

/** 会话只缓存短目录的选择结果，不保留用户正文、参数或模型原文。 */
export interface ToolAdvice {
  readonly key: string
  readonly operations: readonly WorkflowOperation[]
  readonly requestId?: string
}

/** 每次提交只在首次可用的业务帧判断一次。重投影不重发。 */
export interface ToolAdvisorRun {
  attempted: boolean
  /** 本次短分类用于分工，不再推送同一任务的派发建议。 */
  division?: boolean
  /** 仅供主线考虑的目标，实际 ask 必须由用户批准。 */
  peer?: { to: string; title: string; summary: string; status: string; requestId?: string }
  advice?: ToolAdvice
  observation?: RoutingObservation
}

/** 每项选择只保留原始有效期，最近使用次序由 Map 维护。 */
export interface CachedSelection<T> {
  expires: number
  value: T
}

/** 失败冷却只影响本会话新请求，已有选择仍可命中。 */
export interface ToolAdvisorCache {
  readonly entries: Map<string, CachedSelection<ToolAdvice>>
  resumeAt: number
}

/** 每个会话、模型组合和工作树能力组的短窗口。只保存分级与恢复条件。 */
export interface RoutingHistory {
  samples: Array<Exclude<TaskRoutingEvaluation['result'], 'inconclusive'>>
  skips: number
  retryAt: number
  cooldownUntil: number
}

/** 本提交的临时归因，只在指南被接纳后开始统计对应操作。 */
export interface RoutingObservation {
  taskId: string
  title: string
  history: RoutingHistory
  decision: TaskRoutingEvaluation['decision']
  receipt?: TaskModelReceipt
  firstWorkTokens?: Nullable<number>
  waitMs: number
  timeoutMs: number
  redirected?: boolean
  discoveryCalls: number
  operations: Map<string, { first?: string; order?: number; succeeded: boolean }>
  executions: number
}
