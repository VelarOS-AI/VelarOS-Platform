import type { ContextCompletionResult, ContextProjection, ContextRef } from '@velaros-ai/context'
import type { ModelHistoryMessage } from '@velaros-ai/kernel'
import type { CompiledModelRequest } from '@velaros-ai/model'

/** 用户文件的不可变归档引用。 */
export interface ActInputFile {
  readonly ref: { readonly sessionId: string; readonly id: string }
  readonly name: string
  readonly mediaType: string
  readonly bytes?: number
}
/** 原生图像附件，与脚本结果文字分开编码。 */
export interface ActImage {
  readonly type: 'image-data'
  readonly origin?: 'user' | 'capability'
  readonly mediaType: string
  readonly data: string
  readonly label: string
}
/** 用户上传保留原图；宿主准备的预览用于常规模型请求。 */
export interface ActImageUpload extends ActImage {
  readonly preview?: Pick<ActImage, 'data' | 'mediaType'>
}
/** 用户输入，文字、文件引用与真实多模态图片至少提供一项。 */
export interface ActInput {
  /** 父监督器填充的消息来源（引导或续跑）；仅标识来源，不授予权限，持久身份仍以输入 ref 为准。 */
  readonly origin?: { readonly kind: 'parent'; readonly sessionId: string }
  /** 宿主输入身份，回执原样带回；不代表重复提交去重键。 */
  readonly inputId?: string
  /** continue（默认）沿用任务状态与总预算；new 显式开始新任务并保留旧任务归档。 */
  readonly task?: 'continue' | 'new'
  /** 用户正文；允许仅文件或图片输入。 */
  readonly text?: string
  /** 已保存到当前会话的文件引用。 */
  readonly files?: readonly ActInputFile[]
  /** 原始图片数据，与正文独立编码。 */
  readonly images?: readonly ActImageUpload[]
}
/** 核心循环的状态，由真实生命周期变化驱动。 */
export type ActRunStatus =
  | 'thinking'
  | 'executing'
  | 'waiting'
  | 'completed'
  | 'cancelled'
  | 'failed'
  | 'context_blocked'
/** 协议解码器分流的展示增量，不代表程序已经执行。 */
export type ActPreview =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'program'
      readonly index: number
      readonly kind: string
      readonly blobName?: string
      /** 执行声明中的语言，仅在开始预览时提供。 */
      readonly language?: string
      readonly phase: 'start' | 'delta' | 'end'
      readonly text: string
    }
/** 完整文本响应经过协议验证后的控制意图。 */
export interface ActDecodedTurn {
  readonly message: string
  readonly done: boolean
  /** done 声明附带的完成依据；有进行中的目标时，宿主据此在完成检查里结束目标。 */
  readonly completion?: string
  readonly submission?: unknown
  readonly events: readonly ActPreview[]
}
/** 主干向宿主报告的事件。 */
export type ActRunEvent =
  | {
      readonly type: 'turn'
      readonly runId: string
      readonly turnId: string
      /** 封段后首个已编译请求的输入估算，仅供占用预览，不计入用量。 */
      readonly compactedInputTokens?: number
    }
  | {
      readonly type: 'accepted'
      readonly runId: string
      readonly turnId: string
      readonly text: string
      readonly ref: { readonly sessionId: string; readonly id: string }
    }
  | {
      readonly type: 'rejected'
      readonly runId: string
      readonly turnId: string
      readonly message: string
    }
  /** 仅实时通知主线等待的上下文压缩，不进入事件账或改变运行状态。 */
  | {
      readonly type: 'context-compaction'
      readonly runId: string
      readonly phase: 'started' | 'applied' | 'skipped'
      readonly timestamp: number
    }
  | {
      readonly type: 'model-retry'
      readonly reason: 'transport' | 'output-limit'
      /** 仅传输重试携带绝对截止时间，重放事件不重置倒计时。 */
      readonly retry?: { readonly at: number; readonly rateLimited: boolean }
      readonly runId: string
      readonly turnId: string
      readonly message: string
      readonly attempt: number
      readonly maxAttempts: number
    }
  | { readonly type: 'interaction'; readonly runId: string; readonly request: ActInteraction }
  | {
      readonly type: 'input'
      readonly runId: string
      readonly ref: { readonly sessionId: string; readonly id: string }
      readonly inputId?: string
      readonly source?: 'submit' | 'steer'
      /** 已接受输入的正文快照；不作为去重身份。 */
      readonly text?: string
      readonly origin?: ActInput['origin']
    }
  /** 已归入具体模型请求；turnId 指向落盘的请求事实。 */
  | {
      readonly type: 'input-applied'
      readonly runId: string
      readonly ref: { readonly sessionId: string; readonly id: string }
      readonly inputId?: string
      readonly turnId: string
    }
  /** 本轮结束时仍未进入模型请求；后续运行可继续消费。 */
  | {
      readonly type: 'input-retained'
      readonly runId: string
      readonly ref: { readonly sessionId: string; readonly id: string }
      readonly inputId?: string
    }
  | { readonly type: 'answer'; readonly runId: string; readonly id: string }
  | {
      readonly type: 'state'
      readonly runId: string
      readonly status: ActRunStatus
      /** 本次运行已暂停，等待用户继续。普通执行等待不携带此字段。 */
      readonly pause?: { readonly kind: 'output-limit' | 'usage-limit'; readonly message: string }
    }
  | { readonly type: 'text'; readonly runId: string; readonly text: string }
  /** 模型这一轮的思考摘要增量，只作展示：不进上下文、不落事件账，属于最近一个 turn 事件。 */
  | { readonly type: 'reasoning'; readonly runId: string; readonly text: string }
  | {
      readonly type: 'program'
      readonly runId: string
      readonly index: number
      readonly kind: string
      readonly blobName?: string
      /** 执行声明中的语言，仅在开始预览时提供。 */
      readonly language?: string
      readonly phase: 'start' | 'delta' | 'end'
      readonly text: string
    }
  | {
      readonly type: 'usage'
      readonly runId: string
      /** 与持久模型请求账一致的单次身份。 */
      readonly requestId: string
      /** 这一次请求的输入 token，含读自与写进前缀缓存的部分。 */
      readonly inputTokens: number
      readonly outputTokens: number
      /** 输入里读自供应商前缀缓存的 token；供应商不报告时缺省。 */
      readonly cacheReadTokens?: number
      /** 输入里本次写进供应商前缀缓存的 token；供应商不报告时缺省。 */
      readonly cacheWriteTokens?: number
    }
  | {
      readonly type: 'completion'
      readonly runId: string
      readonly completed: boolean
      readonly reason: string
      readonly recovery?: ContextCompletionResult['recovery']
    }
  | { readonly type: 'error'; readonly runId: string; readonly message: string }
  /** 主线到达回合或墙钟上限：已封段并延长截止时间，运行继续。 */
  | { readonly type: 'renewed'; readonly runId: string; readonly cause: 'turns' | 'clock' }
  /** 本次运行连续多步没有进展，已暂停；任务保留，用户的下一条输入继续同一个任务。 */
  | {
      readonly type: 'stalled'
      readonly runId: string
      readonly repeatedSteps: number
      readonly message: string
    }
/** 明确而有界的运行预算。 */
export interface ActRunLimits {
  readonly turns: number
  readonly outputTokens: number
  readonly safetyTokens: number
  readonly projectionChars: number
  readonly recoveryChars: number
  readonly timeoutMs: number
}

/** 准入占用达到水位后按容量与剩余轮数主动封段；实际超窗独立处理。 */
export interface ActContextPolicy {
  /** 无可延续的可发送前缀且剩余不足这么多轮时封段；同时作为严重预警阈值，默认 2。 */
  readonly foldTurns?: number
  /** 无可延续的可发送前缀、剩余不足这么多轮且处在章节边界时封段，默认 8。 */
  readonly boundaryTurns?: number
  /** 封段后剩余仍不足这么多轮，算结构性超载，默认 4。 */
  readonly minTurns?: number
  /** 工作窗口上限（token），与模型输入上限取较小值，默认 200000。 */
  readonly windowTokens?: number
  /** 已保留前缀的工作占用达到窗口这个比例就主动封段，默认 0.8；即使前缀缓存命中也不等到超窗。 */
  readonly compactRatio?: number
  /** 已接受历史帧占输入工作窗口的上限比例，默认 1，缓存优先、仅受总容量限制；可显式降低比例，超额从逻辑历史与当前帧重建，0 每次重建。按同一驱动校准后的边际输入估算，非供应商账单。 */
  readonly retainedFrameRatio?: number
  /** 供应商超窗拒绝与完成检查的修复次数，默认 2。 */
  readonly recoveryAttempts?: number
}

/** 上下文投影所在的段：主循环据此判断增长是否可比、封段是否发生。 */
export interface ActFrameSegment {
  readonly id: string
  readonly index: number
  /** 底座重建次数。 */
  readonly revision: number
  /** 底座里的卷数。 */
  readonly volumes: number
  /** 段内已有的模型响应数。 */
  readonly turns: number
  /** 本段读回上一帧因容量不够只给了引用的材料的次数；不提供时按 0。 */
  readonly faults?: number
}

/** 可恢复运行快照；waiting 的原因通过 pending 交互或后续输入判定。 */
export interface ActRunSnapshot {
  readonly id: string
  readonly sessionId: string
  readonly status: ActRunStatus | 'idle' | 'interrupted'
  readonly pending: readonly ActInteraction[]
}
/** 等待用户提供信息或确认的持久化请求。 */
export interface ActInteraction {
  readonly id: string
  readonly runId: string
  readonly kind: 'input' | 'confirmation' | 'capability'
  readonly message: string
  readonly detail?: unknown
}
/** 宿主对指定交互的回答，不能复用到另一运行。 */
export interface ActAnswer {
  readonly id: string
  readonly runId: string
  readonly value: unknown
}
/** 可按单调游标重放的运行事件。 */
export interface ActEvent {
  readonly sequence: number
  readonly sessionId: string
  readonly runId: string
  readonly event: ActRunEvent
}

/** 一帧编译好的请求，连同它的投影与段状态。 */
export type ActComposedFrame = {
  /** 随最终组帧选中的动态指令身份。 */
  readonly promptIds: readonly string[]
  /** 真正发布的帧审计；宿主未持久化帧时缺席，不能用试算结果代替。 */
  readonly frameRef?: ContextRef
  readonly projection: ContextProjection
  readonly segment?: ActFrameSegment
  /** 本次运行里连续没有进展的步数。 */
  readonly repeatedSteps: number
  /** 本帧含外部观察，重复操作可能是在等待观察源变化。 */
  readonly observed?: boolean
  /** 投影给出的逻辑历史，出线历史可能在它前面保留了此前的帧。 */
  readonly logical: readonly ModelHistoryMessage[]
  /** 本帧运行时材料正文，下一帧据此渲染变化。 */
  readonly body: string
  /** 当前投影授权展示的完整附件集合，含已在保留历史中的附件。 */
  readonly images: readonly ActImage[]
  /** 逻辑条目在本次实际出线中的位置。 */
  readonly positions: readonly number[]
  /** 出线历史是否保留了此前的帧；增长只在同一布局之间比较。 */
  readonly retained: boolean
  /** 本周期允许接纳后保留实际出线，供后续帧核对。 */
  readonly retainFrames: boolean
  /** 记录已有前缀的授权和本次尾部能否接纳；只在响应被接受后推进。 */
  readonly journal?: {
    scope: string
    observationScope?: string
    append: boolean
    inherited?: string
    continued: boolean
  }
  /** 本地历史帧计量供请求审计；重建前的超额值另存，账单仍取真实 usage。 */
  readonly retention: {
    readonly limitTokens: number
    readonly historyTokens: number
    readonly rebuiltFromTokens?: number
    /** 实际容量受阻时的机械候选；仅接受请求后计入回收周期，不含显式低比例回收。 */
    readonly rebuild?: {
      readonly beforeTokens: number
      readonly afterTokens: number
      readonly runwayTurns: number
      readonly repeated: boolean
    }
  }
} & CompiledModelRequest
