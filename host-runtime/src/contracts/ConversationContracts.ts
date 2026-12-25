import type { VelarosSession } from '@velaros-ai/velaros'
import type { ActInvocationSummary } from '@velaros-ai/velaros/contracts'
import type { Nullable } from './Common.js'
export type { Nullable }
export type ConversationSessionEvent = Awaited<
  ReturnType<VelarosSession['events']>
>[number]['event']
export const ConversationInteractionLimits = { messageChars: 8000, answerChars: 8000 } as const
export const ConversationAgentTextMaxChars = 8_000
export type InteractionKind =
  | 'choice'
  | 'form'
  | 'input'
  | 'confirm'
  | 'danger'
  | 'login'
  | 'capability'

/** pending 等回答；answered 已回答或已批准；declined 跳过或拒绝；expired 运行结束前没答，不再有效。 */
type InteractionStatus = 'pending' | 'answered' | 'declined' | 'expired'

export interface InteractionOption {
  id: string
  label: string
  description?: string
  recommended?: boolean
}

export interface InteractionField {
  id: string
  label: string
  kind: 'text' | 'number' | 'boolean' | 'choice'
  options?: InteractionOption[]
  multiple?: boolean
  required?: boolean
  placeholder?: string
}

/** 表单里一项的值：文字、数、真假，或选项 id（多选时是 id 列表）。 */
export type InteractionValue = string | number | boolean | string[]

/**
 * 用户给的回答：选项题是选中的 id 与另写的话，表单是各项的值，提问与能力申请是一段话，确认是批准；
 * 拒绝确认、跳过提问都是 declined，可以带理由。
 */
export interface InteractionAnswer {
  choices?: string[]
  text?: string
  values?: Record<string, InteractionValue>
  approved?: boolean
  declined?: boolean
  reason?: string
}

/**
 * 与用户的一次交互：模型的提问、表单、确认与能力申请，宿主的危险命令确认与登录墙。说明保留原文与换行；
 * 回答后原位写上回答，运行收尾时没答的标成失效。
 */
export interface ConversationInteractionProjection {
  runId: string
  showDetails?: boolean
  /** 请求身份，同一张卡的更新原位替换。 */
  id: string
  kind: InteractionKind
  message: string
  options?: InteractionOption[]
  multiple?: boolean
  allowText?: boolean
  fields?: InteractionField[]
  /** 危险命令的操作：命令与它的工作目录。 */
  operation?: { label: string; target?: string }
  status: InteractionStatus
  answer?: InteractionAnswer
}
export type ConversationAgentStatus =
  | 'running'
  | 'awaiting_input'
  | 'completed'
  | 'failed'
  | 'aborted'

export const ConversationThinkingMaxChars = 200_000

export interface ConversationThinkingProjection {
  /** 思考身份：`conversation:thinking:${runId}:${turnId}`。 */
  id: string
  /** 所属运行与模型回合；渲染层把它归进这次运行的助手消息，排在同一回合的正文前面。 */
  runId: string
  turnId: string
  /** update 带这一回合到目前为止的完整思考；rejected 表示这一回合的响应作废，撤掉它的思考。 */
  phase: 'update' | 'rejected'
  text: string
}

export interface ConversationCommandOutputProjection {
  /** 脚本卡 id。 */
  id: string
  /** 正在跑的那次调用刚吐出的末尾一段，去掉了终端控制序列；空串表示没有在跑的输出了。 */
  text: string
}

/** 每张卡最多带多少字符：界面只露最后几行，多了白占通道。 */
export const ConversationCommandOutputMaxChars = 2_000

export interface ConversationTextProjection {
  /** 同一模型回合的稳定展示身份。 */
  id: string
  /** 所属运行与模型回合；渲染层按运行把回合正文和脚本卡归进同一条助手消息。 */
  runId: string
  turnId: string
  /** preview 是完整预览；accepted 正常结束；rejected 表示控制校验失败，正文仍保留。 */
  phase: 'preview' | 'accepted' | 'rejected'
  /** 完整正文；rejected 也携带已有正文，文本展示不代表工具执行或任务完成。 */
  text: string
  /** 父发送消息的实际请求归属；缺席时尚未纳入。 */
  parentInput?: { appliedTurnId?: string }
}

export type ConversationScriptKind = 'execute' | 'observe' | 'blobs'

type ConversationScriptStatus =
  | 'writing'
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

/** discarded：所在回合没通过协议校验、一段都没执行，渲染层移除这张卡。 */
type ConversationScriptNoticeStatus = ConversationScriptStatus | 'discarded'

export interface ConversationScriptProjection {
  /** 卡片身份：`conversation:script:${runId}:${turnId}:${index}`（程序事件没建出卡时末段是执行身份），同一张卡的更新原位替换。 */
  id: string
  kind: ConversationScriptKind
  language?: 'node' | 'shell' | 'python'
  runId: string
  turnId: string
  status: ConversationScriptNoticeStatus
  /** 宿主首次观察到本次执行进入 running 的时刻；排队和仅有终态的恢复不补造时间。 */
  startedAt?: number
  /** 脚本源码（有界）；编写中可能为空。 */
  source: string
  sourceTruncated: boolean
  blobName?: string
  /** 已落定的标准进程结果，恢复会话后仍可查看。 */
  processOutput?: string
  processOutputTruncated?: boolean
  /** 预检修复摘要；不拼接进源代码或进程输出。 */
  repairNote?: string
  /** 这次执行落定的能力调用，按发出顺序；观察卡是最近一次观察运行的调用。 */
  calls: ActInvocationSummary[]
  /** 脚本本身失败（导入、检查或运行错误）的原因；观察卡还包括登记被拒与最近一次运行失败。 */
  error: Nullable<string>
  /** 这次执行用了多少毫秒；观察卡是最近一次运行的。还没有结果时为 null。 */
  durationMs: Nullable<number>
}

/** 源码展示上限：足够看清一次脚本，又不让单条 notice 过大。 */
export const ConversationScriptSourceMaxChars = 20_000

/** 卡片只承载有界摘要；完整调用与进程结果保留在追踪记录中。 */
export const ConversationScriptPreviewLimits = { input: 2_000, output: 6_000 } as const

// 只在本轮会话中显示，空值结束当前提示。通知不包含模型输出、任务内容或工具路径。
export const ConversationActivityNotice = 'conversation-activity'
const activities = ['orient', 'checking-tools', 'preparing-tools', 'reviewing-steps'] as const
export type ConversationActivity = (typeof activities)[number] | null
export function readConversationActivity(payload: unknown): ConversationActivity | undefined {
  if (!payload || typeof payload !== 'object' || !('activity' in payload)) return
  const { activity } = payload
  return activity === null ? null : activities.find((item) => item === activity)
}

export const ConversationScriptNotice = 'conversation-script'
export const ConversationTextNotice = 'conversation-text'
export const ConversationThinkingNotice = 'conversation-thinking'
export const ConversationWidgetNotice = 'conversation-widget'
export const ConversationCommandOutputNotice = 'conversation-command-output'
export const ConversationAgentNotice = 'conversation-agent'
export const ConversationInteractionNotice = 'conversation-interaction'
export interface ConversationAgentProjection {
  /** 线程身份：`conversation:agent:${executionId}:${jobId}:${n}`，同一个线程的更新原位替换。 */
  id: string
  /** 子 Agent 的稳定身份，续跑时沿用。 */
  agentId: string
  /** 派发或续跑它的那张脚本卡；对不上时为 null，界面按时间落位。 */
  anchorId: Nullable<string>
  /** 本次派发或续跑指定的展示标题。 */
  title?: string
  /** 交代的任务（续跑时是这一段的说明），有界。 */
  task: string
  /** 选用的子任务配置名。 */
  profile: string
  /** 已绑定人员的姓名快照；匿名子任务不携带。 */
  personName?: string
  /** 本次执行绑定的模型标识；尚未解析时缺席。 */
  model?: string
  phase: 'researching' | 'executing' | 'synthesizing' | 'verifying' | 'requesting-model'
  status: ConversationAgentStatus
  /** 这一段最后的回答，有界；还没收束时为空。 */
  answer: string
  /** 没有完成时的原因。 */
  error: Nullable<string>
  /** 子会话持久追踪投影，复用主聊天的正文与脚本卡合同。 */
  activity: Array<
    | { kind: 'conversation-script'; payload: ConversationScriptProjection; timestamp?: number }
    | { kind: 'conversation-text'; payload: ConversationTextProjection; timestamp?: number }
    | { kind: 'conversation-thinking'; payload: ConversationThinkingProjection; timestamp?: number }
  >
  /** 主进程第一次看到它的时刻（毫秒）。 */
  startedAt: number
  /** 最近一次变化的时刻（毫秒）。 */
  updatedAt: number
}

export interface ConversationWidgetProjection {
  /** 同一轮内唯一的展示身份，由 Platform 根据展示键或调用身份生成。 */
  id: string
  runId: string
  /** 给用户看的标题。 */
  title: string
  /** 一段 HTML 片段或以 `<svg` 开头的 SVG，Platform 已核过长度。 */
  code: string
  /** 初始高度（像素），Platform 已收进上下限。 */
  height: number
}

/** 标题与代码的上限，与 Platform `velaros:widget` 的约定一致。 */
export const ConversationWidgetLimits = Object.freeze({
  titleChars: 200,
  codeChars: 120_000,
  minHeight: 120,
  maxHeight: 900,
})
