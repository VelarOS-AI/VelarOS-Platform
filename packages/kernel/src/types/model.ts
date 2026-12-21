/** 真实能力产生的图像附件；正文不进入脚本输出的文字截断路径。 */
export interface ModelImage {
  readonly type: 'image-data'
  /** 图像的直接来源，默认能力输出。 */
  readonly origin?: 'user' | 'capability'
  readonly mediaType: string
  readonly data: string
  readonly label: string
}
/** 中立发送消息，文本与图像由同一编码器封装。 */
export interface ModelUserMessage {
  role: 'user'
  content:
    | string
    | Array<{ type: 'text'; text: string } | { type: 'image'; image: string; mediaType: string }>
  /** 供应商缓存到这条消息为止的前缀；需要显式断点的供应商使用，其余忽略。 */
  cacheBreakpoint?: boolean
  /** 本文是前一条 assistant 原生调用的结果展示；驱动将原样正文放入对应工具回包。 */
  readonly toolResult?: { readonly callId: string; readonly toolName: string }
}
/** 供应商响应的不可解释延续状态；只能随原始完整响应回传给匹配的驱动。 */
export interface ModelContinuation {
  readonly model: string
  readonly format: string
  readonly data: string
  /** 供应商用量给出的保守输入容量预留；密文字符数不是 token 数。 */
  readonly tokens: number
}
/** 供应商中立的可调用入口；业务入参来自正式合同生成的 schema。 */
export interface ModelToolDefinition {
  readonly name: string
  readonly description: string
  readonly schema: Readonly<Record<string, unknown>>
}
/** 完整接收的调用，尚未授权执行。 */
export interface ModelToolCall {
  readonly id: string
  readonly name: string
  readonly input: unknown
}
/** 宿主执行记录交回的结果；必须与被接受的调用身份逐一配对。 */
export interface ModelToolResult {
  readonly id: string
  readonly name: string
  readonly output: unknown
}
/** 已落盘的完整调用往返；正文保持原样，编译器可原子退回文本历史。 */
export interface ModelToolExchange {
  readonly text: string
  readonly calls: readonly ModelToolCall[]
  readonly results: readonly ModelToolResult[]
}
/** 有序历史消息；脚本响应正文与供应商延续状态分开保存。 */
export type ModelHistoryMessage =
  | ModelUserMessage
  | {
      role: 'assistant'
      content: string
      readonly continuation?: ModelContinuation
      readonly toolExchange?: ModelToolExchange
      /** 供应商缓存到这条消息为止的前缀；需要显式断点的供应商使用，其余忽略。 */
      cacheBreakpoint?: boolean
    }
/** Runtime 生成的容量报告，正文来源不能覆盖。 */
export interface ModelContextStatus {
  readonly mode: 'partitioned' | 'runtime-view' | 'incremental-history'
  readonly phase: 'work' | 'maintenance' | 'finalizing'
  readonly frameId: string
  /** 宿主自动封存历史；模型只接收阶段和可操作状态，完整容量报告供宿主计量与审计。 */
  readonly automaticHistory?: true
  readonly pressure: 'normal' | 'warning' | 'critical'
  readonly inputTokens: number
  readonly precision: 'exact' | 'estimate'
  readonly basis: string
  readonly inputLimit: number
  readonly outputReserve: number
  readonly safetyReserve: number
  /** 当前请求输入窗余量；输出额度与整任务期限独立。 */
  readonly remainingTokens: number
  readonly advice: string
  /** 按增长估计当前输入段还能容纳的轮数；自动封段由宿主规划。 */
  readonly runway?: { readonly turns: number; readonly growthPerTurn: number }
  /** 当前段：段号、段内响应数、底座里的卷数。 */
  readonly segment?: { readonly index: number; readonly turns: number; readonly volumes: number }
  /** 上一次请求供应商实际报告的缓存 token；缺项保持未知，完全没有缓存用量时省略。 */
  readonly cache?: { readonly readTokens?: number; readonly writeTokens?: number }
  /** 工作集本身快装不下时的说明；由模型下一轮用代码收紧。 */
  readonly overload?: string
  /** 本次运行连续没有进展的步数与建议；达到暂停阈值时运行暂停等用户。 */
  readonly stall?: { readonly repeatedSteps: number; readonly advice: string }
}
/** 模型驱动的真实请求边界。 */
export interface ModelDriverLimits {
  readonly contextTokens: number
  readonly inputTokens: number
  readonly outputTokens: number
}
/** 材料保持原始来源，模型笔记不能变成系统指令。 */
export interface ModelMaterial {
  readonly ref: string
  readonly origin: string
  readonly text: string
  readonly totalChars: number
}
/** 供应商中立的响应格式；业务含义由装配层定义。 */
export type ModelResponseFormat =
  | {
      /** 标准工具调用与普通文本答复；完整响应的接收门负责执行。 */
      readonly type: 'tools'
      readonly tools: readonly ModelToolDefinition[]
    }
  | {
      /** 原生 JSON 响应模式。 */
      readonly type: 'json'
      /** 稳定的协议名称，不代表可调用工具。 */
      readonly name: string
      /** 模型生成这份响应的用途。 */
      readonly description: string
      /** 完整响应必须通过的 JSON Schema。 */
      readonly schema: Readonly<Record<string, unknown>>
    }
  | {
      /** 原始文本流；业务协议由调用方解析，供应商不做结构化输出。 */
      readonly type: 'text'
    }
/** 当前请求独有的动态材料；完整原生往返不得拆开或改成虚构回执。 */
export interface ModelDynamicInput {
  readonly id: string
  readonly text: string
  /** 只有宿主运行状态，无用户材料、观察原文或工具回执。支持的线路可放到输入历史之外。 */
  readonly hostStateOnly?: true
  readonly exchanges?: ReadonlyArray<{
    readonly exchange: ModelToolExchange
    readonly continuation?: ModelContinuation
  }>
}

/** 同一编码器给出的真实消息布局；位置均为中立消息坐标。 */
export interface ModelRequestLayout {
  readonly messages: ModelHistoryMessage[]
  readonly retainablePrefixLength: number
  readonly historyPositions: readonly number[]
}

/** 一次已经冻结的中立请求。 */
export interface ModelTurnRequest {
  /** 内建请求材料提示的语言；缺省为英文。 */
  readonly promptLanguage?: 'en' | 'zh'
  /** 宿主为单次驱动派发生成的预算身份；不进入供应商消息、缓存键或模型材料。 */
  readonly budgetRequestId?: string
  /** 仅供宿主并发准入与计量，不编码到供应商输入。缺省为前台。 */
  readonly background?: 'history' | 'memory' | 'routing' | 'division' | 'brief' | 'progress'
  /** 可选请求编译后的输入估算与最大输出之和，仅作宿主调度预留。 */
  readonly backgroundTokens?: number
  /** ProviderRequestCompiler 封存的实际 prompt；驱动不能重新选择或压缩材料。 */
  readonly compiledPrompt?: string
  /** 当前观察与局部历史材料，仅本轮发送，不进入增量前缀。 */
  readonly dynamic?: ModelDynamicInput
  /** 本轮控制标记与修复说明，位于完整动态区之后，不进入增量前缀。 */
  readonly protocol?: string
  /** 历史与当前材料分开编码，不能伪造 tool 消息。 */
  readonly history?: readonly ModelHistoryMessage[]
  /** 当前发送帧的宿主容量状态。 */
  readonly contextStatus?: ModelContextStatus
  /** 当前发布视图引用的真实附件，按能力产生的顺序发送。 */
  readonly images?: readonly ModelImage[]
  readonly instructions: string
  readonly materials: readonly ModelMaterial[]
  /** 模型本轮的文本或结构化响应模式。 */
  readonly response: ModelResponseFormat
  readonly mode: 'work' | 'maintenance'
  readonly outputTokens: number
  /** 会话级的前缀缓存键；驱动按供应商翻译，不支持的供应商忽略。 */
  readonly cacheKey?: string
}
/** 编码后预算；估算必须说明口径。 */
export interface ModelInputEstimate {
  /** 驱动已用同一路由实测输入校准；调用者保留该估算，不再次用会话样本缩小。 */
  readonly calibration?: 'provider-usage'
  /** 可相加的发送结构文本字节，不冒充供应商 token；图像和密文容量单列。 */
  readonly composition?: {
    readonly unit: 'utf8-bytes'
    readonly system: number
    readonly tools: number
    readonly assistantHistory: number
    readonly userHistory: number
    readonly toolResults: number
    readonly current: number
    readonly framing: number
    readonly total: number
  }
  readonly tokens: number
  readonly precision: 'exact' | 'estimate'
  readonly basis: string
  /** tokens 中按每张固定数计入的图片部分；按实测用量校准时只校准其余的文本部分。 */
  readonly images?: { readonly count: number; readonly tokens: number }
  /** 已计入 tokens 的不透明延续状态容量，不能用文本密度缩小。 */
  readonly opaqueTokens?: number
}
/** 流式响应仅传递模型事实；控制状态由 Agent 决定。 */
export type ModelTurnDelta =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'tool-call'; readonly value: ModelToolCall }
  /** 供应商给的思考摘要增量：只供宿主展示，不进上下文，也不参与协议解码。 */
  | { readonly type: 'reasoning'; readonly text: string }
  /** 完整响应的供应商状态；Agent 只在响应被接受后持久化，不作为宿主展示事件。 */
  | { readonly type: 'continuation'; readonly value: ModelContinuation }
  | { readonly type: 'output'; readonly value: unknown }
  | {
      readonly type: 'usage'
      readonly inputTokens: number
      readonly outputTokens: number
      /** 输入里读自供应商前缀缓存的 token；供应商不报告时缺省。 */
      readonly cacheReadTokens?: number
      /** 输入里本次写进供应商前缀缓存的 token；供应商不报告时缺省。 */
      readonly cacheWriteTokens?: number
    }
  | {
      readonly type: 'error'
      readonly code: 'context-limit' | 'output-limit' | 'provider'
      readonly message: string
      /** SDK 确认的 HTTP 状态；已建立流内的错误可能没有 HTTP 状态。 */
      readonly httpStatus?: number
      /** 驱动确认是瞬时传输故障时给出的退避毫秒；宿主仅可重试尚未接受的响应。 */
      readonly retryAfterMs?: number
      /** 供应商故障类别可要求比运行时默认值更少的重试次数。 */
      readonly maxRetries?: number
    }
  | { readonly type: 'finish'; readonly reason: 'stop' | 'length' }
