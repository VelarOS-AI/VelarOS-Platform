import type { ActTurnTrace, TaskModelReceipt } from './trace.js'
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

export interface TaskRelation {
  relation: 'new' | 'continue' | 'supplement' | 'correction' | 'followup' | 'resume' | 'independent'
  /** 仅引用本次提交前看到的任务和变更下标。 */
  topic?: number
  replace?: number
}

/** 后台核对的用户约束。仅是复核提示，不是执行授权或成功证明。 */
export interface TaskReview {
  confirmed: string[]
  revoked: string[]
  criteria: string[]
  gaps: string[]
}

export interface RoutingTask {
  review?: TaskReview
  goal: string
  updates: string[]
  brief?: WorkBrief
}

export interface RoutingContext {
  /** 按时间从旧到新，当前提交不在其中。 */
  turns: { user: string; assistant: string }[]
  /** 第一项为当前任务，后续为可恢复任务。 */
  tasks: RoutingTask[]
  recent: string[]
}

/** 同一输入的落盘版本，模型只能提供 brief 和建议。 */
export interface BriefRecord extends BriefOverview {
  scope?: string
  routing?: Pick<RoutingContext, 'turns' | 'tasks'>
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
  /** 明确跳过前置调度时单独记录原因，不伪造模型用量。 */
  skipPreflight?(reason: 'continuation' | 'inherited' | 'disabled' | 'unavailable'): Promise<void>
  /** 仅记录宿主辅助请求的计量字段，不写入输入、回答或工具材料。 */
  recordAuxiliary?(
    receipt: Pick<TaskModelReceipt, 'model' | 'durationMs' | 'finishReason' | 'usage'> & {
      purpose: 'task-decision' | 'task-repair' | 'environment-setup' | 'skill-capture'
    }
  ): Promise<void>
  /** 当前输入的私有调度快照，与跨会话简报隔离。 */
  routingContext(): Promise<RoutingContext>
  /** 只接纳本轮前置判断一次，不接受模型生成的任意指令文本。 */
  recordRelation(selection: TaskRelation): void
  /** 每轮清空候选，仅保留最后一次被接纳的答复。 */
  response(event: { type: 'turn' | 'rejected' } | { type: 'accepted'; text: string }): void
  /** 仅校验交付载体与执行状态，不判定自然语言内容正确性。 */
  delivery(): { status: 'missing' | 'unfinished' | 'submitted'; answer: string }
  checkpoint(state: BriefCheckpoint): void
  trace(trace: ActTurnTrace): void
  steer(text: string): void
  finish(status: Exclude<BriefOverview['status'], 'running'>, answer: string): Promise<void>
}
