import type { ActTurnTrace } from './trace.js'
import type { TaskPlan } from '@velaros-ai/context'
/** 给目录的有限投影，不暴露任务身份、对话、内部证据或私有建议。 */
export interface BriefOverview {
  summary: string
  startedAt: number
  status: 'running' | 'completed' | 'waiting' | 'cancelled' | 'failed' | 'interrupted'
  stale: boolean
}

/** 同一逻辑任务的最新成果与尚待验证的部分。 */
export interface WorkBrief {
  summary: string
  objective: string
  completed: string[]
  remaining: string[]
  blockers: string[]
  artifacts: string[]
}

/** 仅向收到本轮结果的输入框返回，不参与会话路由。 */
export interface BriefSuggestion {
  title: string
  prompt: string
  reason: string
  confidence: number
}

/** 同一输入的落盘版本，模型只能提供 brief 和建议。 */
export interface BriefRecord extends BriefOverview {
  taskId: string
  inputId: string
  brief?: WorkBrief
  language: 'zh' | 'en'
  suggestions: BriefSuggestion[]
}

/** 计划与最后已接纳工作树的有界状态。 */
export interface BriefCheckpoint {
  taskId?: string
  plan?: TaskPlan
  blocked?: Record<number, (string | number)[]>
  ready?: number
  collaboration?: { delivered: number; awaitingReply: number; running: number }
}

/** 一次准入拥有证据更新权，跨运行延续同一个逻辑任务。 */
export interface SessionBriefRunApi {
  checkpoint(state: BriefCheckpoint): void
  trace(trace: ActTurnTrace): void
  steer(text: string): void
  finish(status: Exclude<BriefOverview['status'], 'running'>, answer: string): Promise<void>
}
