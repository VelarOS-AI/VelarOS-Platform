import type { ContextRecord } from '@velaros-ai/context'
import type { ProviderRequestAudit } from '@velaros-ai/model/contracts'

import type { TaskToolUsage } from './tool-usage.js'
import type { ModelToolBinding } from './model-tools.js'
import type { ObservationCollection, ScriptControlReceipt } from './runtime.js'

/** 宿主诊断采样，不含正文、参数或资源路径；阶段可能嵌套，不能相加当作墙钟总耗时。 */
export interface RuntimeMetric {
  /** 会话身份。 */
  readonly sessionId: string
  /** 存储操作或效果等待阶段。 */
  readonly phase: 'storage' | 'effect-wait' | 'effect-run'
  /** 存储方法名或能力操作名。 */
  readonly operation: string
  /** 单调时钟的毫秒差。 */
  readonly durationMs: number
  /** 阶段是否正常返回；不代表外部效果已提交。 */
  readonly succeeded: boolean
  /** 关联到脚本执行，存储采样不推断执行归属。 */
  readonly executionId?: string
}

/** 会话内的原始记录，正文只按总字符预算截取，完整内容可经 context.read 召回。 */
export interface ActTraceRecord {
  readonly ref: { readonly sessionId: string; readonly id: string }
  /** 原始归档时间；旧宿主可省略，消费者不能用重读时刻改写历史时间。 */
  readonly createdAt?: string
  readonly sequence: number
  readonly title: string
  readonly chars: number
  readonly body: Nullable<string>
  readonly truncated: boolean
  readonly sources: ReadonlyArray<{ readonly sessionId: string; readonly id: string }>
}

/** Kernel 调用事实的有界展示；原始回执与外部效果分别表达。 */
export interface ActInvocationSummary {
  /** 独立提交事实；补丁缺失时只展示事务摘要，不能推算净差异。 */
  readonly projectChange?: {
    readonly root: string
    readonly transactionId: string
    readonly lifecycle: 'applied' | 'rolled_back'
    readonly changedFiles: readonly string[]
    readonly fileStats?: Readonly<
      Record<string, { readonly additions: number; readonly deletions: number }>
    >
    readonly omittedFiles: number
    readonly diff: string
    readonly patchOmitted: boolean
  }
  /** 实际调用的模块。 */
  readonly moduleId: string
  /** 实际调用的操作。 */
  readonly operation: string
  /** 没有终态回执时保持 pending，不根据会话结束推断成功。 */
  readonly status: 'pending' | 'succeeded' | 'failed' | 'cancelled'
  /** 原始回执中的外部效果；无回执时未知。 */
  readonly effect: 'none' | 'committed' | 'partial' | 'unknown'
  /** 有界参数原文；正文预算不足时可能为空。 */
  readonly input: string
  /** 有界返回值或错误原文；无回执时为空。 */
  readonly output: string
  /** 参数是否被裁剪。 */
  readonly inputTruncated: boolean
  /** 返回值或错误是否被裁剪。 */
  readonly outputTruncated: boolean
}

/** 一次执行没成功的原因。 */
export interface ActExecutionFailure {
  /** 失败类别：SCRIPT_CHECK、NEEDS_MODULES、UNSETTLED、INTERRUPTED，或运行与脚本自己的错误码。 */
  readonly code: string
  /** 一句话原因。 */
  readonly message: string
  /** 出错在源码第几行，从 1 起；换算不出来时为 null。 */
  readonly line: Nullable<number>
}

/** 本回合响应派发的一段 execute；状态由持久结果与调用回执推出，宿主不必解析内部记录。 */
export interface ActExecutionSummary {
  /** 可识别的归档源码语言，供宿主渲染执行记录。 */
  readonly language?: string
  /** 本次模型预检，包括未执行的拒绝草稿；重试只按引用关联。 */
  readonly preflight?: NonNullable<ScriptControlReceipt['preflight']> & {
    readonly draftRef?: string
  }
  /** 原生进程的退出状态、日志路径与有界输出；与 Kernel 调用回执分开。 */
  readonly processOutput?: string
  /** 原生进程输出是否被本页正文预算裁剪。 */
  readonly processOutputTruncated?: boolean
  /** 执行身份，与 invocations[].executionId 对应。 */
  readonly executionId: string
  /** 在本回合响应的 execute 声明里排第几，从 0 起；同一回合的第几个 execute 程序事件与它对应。 */
  readonly position: number
  /** queued 表示等待执行槽；running 表示已开始；unknown 表示有调用的外部效果未知，需要先核对。 */
  readonly status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'
  /** 脚本没成功时的原因；运行中、成功，或只是效果未知时为 null。 */
  readonly failure: Nullable<ActExecutionFailure>
  /** 这次执行用了多少毫秒，取自持久结果；还没有结果或没过检查时为 null。 */
  readonly durationMs: Nullable<number>
  /** 实际运行的源码，受本页正文预算约束。 */
  readonly source: string
  /** 源码是否被截断。 */
  readonly sourceTruncated: boolean
}

/** 本回合响应里 observe 声明的登记结果；登记本身不运行程序，新版本从下一回合起每帧运行。 */
export interface ActObservationRegistration {
  /** updated 登记了新版本，unchanged 与当前版本一样，cleared 清掉了观察，rejected 没登记上。 */
  readonly status: 'updated' | 'unchanged' | 'cleared' | 'rejected' | 'selected'
  readonly selectionRef?: string
  /** 没登记上的原因；登记上了为 null。 */
  readonly failure: Nullable<ActExecutionFailure>
  /** 登记的源码，受本页正文预算约束；清除时为空。 */
  readonly source: string
  /** 源码是否被截断。 */
  readonly sourceTruncated: boolean
}

/** 本回合所用的观察；复用与暂停保留原执行身份和原采集时刻。 */
export interface ActObservationRun {
  /** collected 才是本轮真实执行；旧记录省略时保持原来的采集语义。 */
  readonly collection?: ObservationCollection
  /** 运行身份，与 invocations[].executionId 对应。 */
  readonly executionId: string
  /** 还没有结果时是 running；unknown 表示有调用的外部效果未知，需要先核对。 */
  readonly status: ActExecutionSummary['status']
  /** 观察没成功时的原因；运行中、成功，或只是效果未知时为 null。 */
  readonly failure: Nullable<ActExecutionFailure>
  /** 这次观察用了多少毫秒，取自持久结果；还没有结果时为 null。 */
  readonly durationMs: Nullable<number>
  /** 实际运行的源码，受本页正文预算约束。 */
  readonly source: string
  /** 源码是否被截断。 */
  readonly sourceTruncated: boolean
}

/** 本回合与持续观察有关的两件事，宿主据此展示观察，不必解析内部记录。 */
export interface ActObservationSummary {
  /** 这一回合响应登记的观察；这一回合没有 observe 声明时为 null。 */
  readonly registration: Nullable<ActObservationRegistration>
  /** 喂进这一回合请求的观察运行；当时没有观察时为 null。 */
  readonly run: Nullable<ActObservationRun>
}

/**
 * 本回合执行里的一次子任务派发或高级检索。每次启动或续跑有独立的状态、回答与耗时。
 * 宿主据此展示子任务，不必解析内部记录。
 */
export interface ActAgentSummary {
  /** 本次派发或续跑阶段的原始开始时刻（毫秒）；没有持久事实时省略。 */
  readonly startedAt?: number
  /** 子任务的 job.id 或高级检索的 searchId。 */
  readonly id: string
  /** 子任务自己的会话，按它读支线的追踪。 */
  readonly sessionId: string
  /** 派发或续跑它的那段执行，与 executions[].executionId 对应。 */
  readonly executionId: string
  /** 选用的配置名。 */
  readonly profile: string
  /** 本次派发或续跑指定的展示标题。 */
  readonly title?: string
  /** 派发时交代的任务（续跑时是这一阶段的说明），受本页正文预算约束。 */
  readonly task: string
  /** 这一段现在的状态。 */
  readonly status: 'running' | 'waiting' | 'completed' | 'cancelled' | 'failed' | 'interrupted'
  /** 没有完成时的原因；没有原因时为 null。 */
  readonly error: Nullable<string>
  /** 这一段最后接纳的一段回答，受本页正文预算约束；还没收束或没有回答时为空。 */
  readonly answer: string
  /** 回答是否被截断。 */
  readonly answerTruncated: boolean
  /** 从这一段开始（派发或续跑）到收束用了多少毫秒；还没收束时为 null。 */
  readonly durationMs: Nullable<number>
}

/** 追踪里子任务的一段：从派发或续跑写下的那份记录起，到这一段最新的那份；job 是最新那份的内容。 */
export interface TraceChildPhase {
  readonly first: ContextRecord
  readonly last: ContextRecord
  readonly job: Record<string, unknown>
}

/** 请求的有界元数据；不保存完整请求，也不证明供应商已收到请求。 */
export interface ActRequestSummary
  extends Omit<ProviderRequestAudit, 'schemaVersion' | 'requestFingerprint'> {
  /** 实际完整 live 请求的内容指纹，不由展示元数据重新推算。 */
  readonly fingerprint: string
}

/** 请求的真实收束与供应商计数；估算和缺项都不能代替已报告用量。 */
export interface ActModelAccounting {
  readonly status: 'settled' | 'inflight' | 'unknown'
  readonly outcome: Nullable<'accepted' | 'rejected'>
  readonly finishReason: Nullable<'stop' | 'length'>
  readonly error: Nullable<{ readonly code: Nullable<string>; readonly message: Nullable<string> }>
  readonly usage: {
    readonly coverage: 'known' | 'unknown' | 'inflight'
    readonly inputTokens: Nullable<number>
    readonly outputTokens: Nullable<number>
    readonly cacheReadTokens: Nullable<number>
    readonly cacheWriteTokens: Nullable<number>
  }
}

/** 只含接纳当时的信息，不包含计划正文或模型材料。 */
export interface HistorySchedule {
  readonly segment: string
  readonly revision: number
  readonly from: number
  readonly turn: number
  readonly inputTokens: number
  readonly inputLimit: number
  readonly growth: Nullable<number>
  readonly runway: Nullable<number>
  readonly cacheRatio: Nullable<number>
  readonly cacheSamples: number
  readonly safeTurns: number
  readonly steps: number
  readonly remainingSteps: number
  /** 当前同段业务节奏和本会话同一整理模型的完成耗时。样本不足时不预测。 */
  readonly timing?: {
    readonly intervalMs: number
    readonly preparationMs: number
    readonly intervalSamples: number
    readonly preparationSamples: number
    /** 已派发但封段时尚未交付的次数，不能当作完整耗时。 */
    readonly sealMisses: number
    readonly availableMs: number
    readonly requiredTurns: number
  }
  readonly trigger: 'runway' | 'faults' | 'occupancy' | 'boundary' | 'latency'
  readonly reason:
    | 'explicit'
    | 'urgent'
    | 'cache'
    | 'headroom'
    | 'latency'
    | 'no-plan'
    | 'unfinished'
    | 'busy'
    | 'final-step'
    | 'resumed'
}

/** 候选已产生，但在自然封段时没有通过复核。 */
export type HistoryRejection =
  | 'stale'
  | 'invalid-evidence'
  | 'not-shorter'
  | 'no-space'
  | 'conflict'

/** 同一次后台作业可以产生多次请求。只统计可核实的准备、封段和采用。 */
export interface HistoryJob {
  readonly schedule: HistorySchedule
  readonly activityId: Nullable<string>
  readonly requestIds: readonly string[]
  readonly startedAt: Nullable<string>
  readonly readyAt: Nullable<string>
  readonly sealedAt: Nullable<string>
  readonly outcome:
    | HistoryRejection
    | 'deferred'
    | 'budget'
    | 'capacity'
    | 'adopted'
    | 'shadow'
    | 'cancelled'
    | 'rejected'
    | 'not-dispatched'
    | 'not-ready'
    | 'superseded'
    | 'sealed-without-use'
    | 'ended-unsealed'
    | 'pending'
    | 'unknown'
}

/** 一次实际模型请求及其执行证据；缺失部分明确列入 gaps。 */
export interface ActTurnTrace {
  /** 仅在可证明未派发时为 false。 */
  readonly dispatched?: boolean
  /** 与紧急恢复区分的异步整理活动。 */
  readonly automatic?: boolean
  readonly historySchedule?: HistorySchedule
  /** 单次历史请求的协议结果。提交成功不保证候选被采用。 */
  readonly history?: {
    readonly mode: 'apply' | 'shadow'
    readonly readOffered: boolean
    readonly outcome: 'submit' | 'read' | 'cancelled' | 'call-limit' | 'rejected'
  }
  readonly sessionId: string
  readonly turnId: string
  readonly runId: string
  readonly turn: number
  readonly repair: number
  /** 单调时钟测量；缺失保留 null。准备耗时仅记在首个尝试；模型耗时包含流消费者处理，不等于供应商服务时间。 */
  readonly timing: {
    readonly observationMs: Nullable<number>
    readonly contextMs: Nullable<number>
    readonly modelMs: Nullable<number>
    readonly firstTextMs: Nullable<number>
  }
  /** usage 的覆盖独立于协议接受状态；已拒绝请求仍可能有实际计数。 */
  readonly modelAccounting: ActModelAccounting
  /** 请求审计仅含有界元数据、指纹和实际发布帧的引用。 */
  readonly request: ActTraceRecord
  /** 编译器登记的有界请求元数据；缺失事实时为 null。 */
  readonly requestSummary: Nullable<ActRequestSummary>
  /** 已接受或部分收到的模型原文。 */
  readonly response: Nullable<ActTraceRecord>
  /** 完整协议判定、解析结果或拒绝原因。 */
  readonly decision: Nullable<ActTraceRecord>
  /** 调度身份及对应源码、控制回执、结果、租约变化。 */
  readonly records: readonly ActTraceRecord[]
  /** 本回合响应派发的一次性执行，按声明顺序；租约带进本帧的旧结果不在这里。 */
  readonly executions: readonly ActExecutionSummary[]
  /** 本回合登记的观察与喂进这一回合请求的观察运行；观察运行的调用也在 invocations 里。 */
  readonly observation: ActObservationSummary
  /** 本回合执行里派发或续跑的子任务，按调用顺序。 */
  readonly agents: readonly ActAgentSummary[]
  /** Kernel 权威调用记录的有界 JSON；空数组不证明世界没有发生效果。 */
  readonly invocations: ReadonlyArray<{
    readonly id: string
    readonly executionId: string
    readonly chars: number
    readonly body: string
    readonly truncated: boolean
    readonly summary: ActInvocationSummary
  }>
  /** 同一 run 的下一请求，可继续查询其真实视图和差量。 */
  readonly nextTurnId: Nullable<string>
  /** 元数据快照版本；追踪期间执行可能仍在推进。 */
  readonly snapshotVersion: number
  readonly gaps: readonly string[]
}

/** 宿主分页读取某个根任务及其支线，正文预算为本页共用。 */
export interface ActTraceQuery {
  /** 省略时读取根会话；支线必须有该根的持久归属记录。 */
  readonly sessionId?: string
  /** 仅列出此记录序号之后的模型请求。 */
  readonly after?: number
  /** 一页最多请求数，默认 8，上限 32。 */
  readonly limit?: number
  /** 会话活动独立按 script:execution 起始记录序号分页，不依赖是否发出了模型请求。 */
  readonly activityAfter?: number
  /** 一页最多活动数，默认 8，上限 32；与模型请求分页共用正文预算。 */
  readonly activityLimit?: number
  /** 宿主调试展示现存原文的完整正文；仍按 limit 分页，忽略 maxChars，不重建未归档的模型请求。 */
  readonly fullContent?: boolean
  /** 一页正文字符上限，默认一百万，上限八百万。fullContent 为 true 时不使用。 */
  readonly maxChars?: number
}

/** 宿主实际开始的一次脚本阶段；原始失败与当前 Kernel 回执分别保留，不互相覆盖。 */
export interface ActSessionActivityEntry {
  readonly executionId: string
  readonly taskId: Nullable<string>
  readonly mode: Nullable<'execute' | 'observe'>
  readonly kind: 'snapshot-capture' | 'script-execution' | 'unknown'
  readonly startedSequence: number
  readonly startRef: { readonly sessionId: string; readonly id: string }
  readonly resultRef: Nullable<{ readonly sessionId: string; readonly id: string }>
  readonly records: readonly ActTraceRecord[]
  readonly invocations: ActTurnTrace['invocations']
  readonly gaps: readonly string[]
}

/** 会话活动不归入尚未发送的模型帧；旧页重读才能取得已开始活动的迟到回执。 */
export interface ActSessionActivityPage {
  readonly scope: 'session'
  readonly sessionId: string
  readonly entries: readonly ActSessionActivityEntry[]
  /** 下一页起始记录游标，与模型请求的 nextAfter 分开；无后续起始记录时为 null。 */
  readonly nextAfter: Nullable<number>
  /** 仅是 Context 目录快照版本；Kernel journal 逐执行读取，二者不是跨库原子快照。 */
  readonly snapshotVersion: Nullable<number>
}

/** 持久追踪可在支线关闭后读取，活动回合需重读以取得后续回执。 */
export interface ActTracePage {
  /** 宿主请求的根会话。 */
  readonly rootSessionId: string
  /** 本页实际读取的会话。 */
  readonly sessionId: string
  /** 根当前任务的已登记支线，用于后续按 sessionId 读取。 */
  readonly branches: readonly ModelToolBinding[]
  /** 按请求记录顺序返回。 */
  readonly turns: readonly ActTurnTrace[]
  /** 首请求前、请求间和无请求的真实执行阶段；独立游标，不增加模型回合数。 */
  readonly sessionActivity: ActSessionActivityPage
  /** 模型请求只统计本页；核查费用是指定会话快照的累计总账，同会话各页不可相加。 */
  readonly accounting: {
    /** 模型脚本预检的本页样本，排除控制操作；分母为零或缺少用量时不填估算数。 */
    readonly programs: {
      readonly initial: number
      readonly syntaxErrors: number
      readonly initialSyntaxErrorRate: Nullable<number>
      readonly automatic: number
      readonly retries: number
      readonly localRepairSuccessRate: Nullable<number>
      readonly repairTokens: Nullable<number>
      readonly visible: number
      readonly failures: number
      readonly visibleFailureRate: Nullable<number>
    }
    /** 本页实际返回请求的用量覆盖数量。 */
    readonly modelRequests: {
      readonly known: number
      readonly unknown: number
      readonly inflight: number
    }
  }
  /** 有后续请求时的分页游标，否则为 null。 */
  readonly nextAfter: Nullable<number>
  /** 读取开始时的会话快照代次。 */
  readonly snapshotVersion: Nullable<number>
}

/** 逻辑任务的调用归属。 */
export type TaskModelRole =
  | 'work'
  | 'agent'
  | 'search'
  | 'history'
  | 'recovery'
  | 'memory'
  | 'brief'
  | 'routing'
  | 'auxiliary'

/** 按调用身份去重后的模型计量，不含材料正文。 */
export interface TaskModelReceipt {
  readonly requestId: string
  /** 收尾简报同时交付的建议条数。关闭或未生成时省略。 */
  readonly suggestions?: number
  /** 同一复盘请求的落地结果。不包含原句、技能名称、目录或审批内容。 */
  readonly memoryResult?: 'pending' | 'saved' | 'skipped' | 'failed'
  readonly skillResult?: 'pending' | 'saved' | 'declined' | 'skipped' | 'failed'
  readonly role: TaskModelRole
  readonly purpose?:
    | 'task-decision'
    | 'task-repair'
    | 'environment-setup'
    | 'skill-capture'
    | 'progress'
    | 'brief'
  readonly finishReason?: ActModelAccounting['finishReason']
  readonly outcome?: ActModelAccounting['outcome']
  readonly model: Nullable<string>
  readonly durationMs: Nullable<number>
  readonly usage: ActModelAccounting['usage']
  /** 选路按指南实际交付计，摘要与记忆按实际采用计。 */
  readonly adopted: Nullable<boolean>
  /** 分类结果与实际交付分别记录，不保存任务、目录或回答原文。 */
  readonly routing?: 'selected' | 'abstained' | 'invalid' | 'timeout' | 'cancelled' | 'failed'
  readonly history?: ActTurnTrace['history']
}

/** 每百万 token 的同币种价格。缓存计数含在输入总量内。 */
export interface TaskModelPrice {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
}

/** 单次有候选的工具选路。只统计送达后本次执行的事实，不能推断节省金额。 */
export interface TaskRoutingEvaluation {
  readonly decision: 'classify' | 'probe' | 'cache' | 'backoff' | 'cooldown' | 'unavailable'
  readonly requestId: Nullable<string>
  readonly priorSamples: number
  readonly priorDirect: number
  readonly delivered: number
  readonly used: number
  readonly succeeded: number
  readonly firstSucceeded: number
  readonly discoveryCalls: number
  readonly completed: boolean
  /** 输入扣除缓存读取后加输出，只比较数量。缺失读缓存或用量时未知。 */
  readonly firstWorkTokens: Nullable<number>
  readonly routingTokens: Nullable<number>
  readonly waitMs: number
  readonly result: 'direct' | 'costly' | 'miss' | 'inconclusive'
  /** 后续符合条件的新分类最多再跳过几次。 */
  readonly remainingSkips: number
}

/** 当前任务或其继续运行的累计实测账本。 */
export interface TaskLedger {
  /** 没有发起前置请求的原因，不计入模型调用数。 */
  readonly skippedPreflight?: 'continuation' | 'inherited' | 'disabled' | 'unavailable'
  readonly taskId: string
  readonly status: string
  readonly elapsedMs: Nullable<number>
  readonly requests: readonly TaskModelReceipt[]
  readonly routing: readonly TaskRoutingEvaluation[]
  readonly historyJobs: readonly HistoryJob[]
  readonly totals: Record<
    TaskModelRole,
    {
      calls: number
      unknown: number
      knownInput: number
      knownOutput: number
      knownCacheRead: number
      knownCacheWrite: number
      unknownCache: number
      unusedCalls: number
      unusedKnownTokens: number
      knownModelMs: number
    }
  >
  readonly tools: {
    /** 主会话的详细计数，由 toolUsage 选项开启。外层合计仍包含任务支线。 */
    session?: TaskToolUsage
    calls: number
    failed: number
    unresolved: number
    discovery: number
    reads: number
    repeatedReads: number
    truncatedReads: number
    byOperation: Record<string, number>
  }
  readonly gaps: number
  readonly estimatedCost: Nullable<number>
}

/** 两个游标各自推进：回合序列与活动序列，谁先读完谁停。 */
export interface TraceInvocationCursor {
  after?: number
  activityAfter?: number
}

export type TraceInvocationRecord = {
  sessionId: string
  invocation: ActTracePage['turns'][number]['invocations'][number]
}

export interface TraceInvocationReadInput {
  /** 只读追踪；调用方必须持有当前根会话的读写句柄。 */
  read: (query: ActTraceQuery) => Promise<ActTracePage>
  rootSessionId: string
  /** 每个会话的增量位置；给 baseline 时会被改写为这次的末尾。 */
  cursors?: Map<string, TraceInvocationCursor>
  /** 只把游标挪到本次读到的最末一条之前，用于「从下一轮开始算」的基线。 */
  baseline?: boolean
  signal?: AbortSignal
  /** 只取根会话的这些回合；子会话不限。给了值就跟随子 Agent 会话。 */
  turnIds?: readonly string[]
}

export interface TraceInvocationReadResult {
  records: TraceInvocationRecord[]
  cursors: Map<string, TraceInvocationCursor>
}

/** 改动卡里一张文件卡的可合并字段。 */
export interface MergedFileChange {
  status: 'added' | 'modified' | 'deleted'
  additions: number
  deletions: number
  patchOmitted: boolean
  statsOmitted: boolean
}

export interface MergeCommitFileInput {
  /** 这张卡在本轮第一次出现；重复出现只把状态收敛成 modified。 */
  firstChange: boolean
  /** 回执的版本表判定：新增、删除或修改。 */
  added: boolean
  deleted: boolean
  /** 回执自己声明补丁被省略。 */
  patchOmitted: boolean
  /** 回执给出本文件的行数统计；缺失时用解析出的补丁行数。 */
  stats?: { additions: number; deletions: number }
  /** 已解析出的补丁行数；用于统计缺失时的回退。 */
  patches: readonly { additions: number; deletions: number }[]
  /** 是否真的解析出了补丁正文；没有正文且统计非零时同样视为补丁被省略。 */
  hasPatchText: boolean
}

export type Invocation = ActTracePage['turns'][number]['invocations'][number]

/** 一次已落地项目提交的规范事实；两个宿主都只从这里取字段。 */
export interface ProjectCommitReceipt {
  /** 调用身份：同一调用重复出现时用于去重。 */
  key: string
  /** 事务身份：会话 + 规范化根 + 事务号；重试换了调用号也不会重复计一次。 */
  transactionKey: string
  transactionId: string
  root: string
  paths: string[]
  diff: string
  patchOmitted: boolean
  oldRevisions: Record<string, unknown>
  newRevisions: Record<string, unknown>
  fileStats: Record<string, { additions: number; deletions: number }>
}
