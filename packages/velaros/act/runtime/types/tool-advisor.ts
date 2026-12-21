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
  advice?: ToolAdvice
}

/** 失败冷却只影响本会话新请求，已有选择仍可命中。 */
export interface ToolAdvisorCache {
  readonly entries: Map<string, ToolAdvice>
  resumeAt: number
}
