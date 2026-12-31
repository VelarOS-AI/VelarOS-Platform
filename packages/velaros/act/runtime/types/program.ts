import type { TaskPlan, TaskPlanStep } from '@velaros-ai/context'
import type { CodeProgramRequest } from '@velaros-ai/script'

import type { NativeExecutionControl } from './native-tools.js'
import type { ObservationHistoryRequest } from './observation.js'
import type { ScriptControlReceipt, ScriptProgramVersion } from './runtime.js'
import type { ScriptSubmission } from './session.js'

/** 完整响应内已经绑定原文与参数的程序提交。 */
export interface ScriptProtocolSubmission {
  readonly observationTurns?: number
  /** 模型提交的可选计划快照，同一完整响应只允许一个。 */
  readonly plan?: readonly TaskPlanStep[]
  /** 稳定观察更新或显式清除。 */
  readonly observe?: LooseOptional<ScriptSubmission['observe']>
  /** 按原文出现顺序组织的程序；多程序默认并行，显式 async:false 等待前序。 */
  readonly executions: ReadonlyArray<{
    readonly program: NonNullable<ScriptSubmission['execute']>
    /** 多程序默认并行、按依赖等待；false 等待前序；service 需要立即交付句柄。 */
    readonly async?: boolean | 'service'
    /** 仅共用编译器验证结构化控制后签发，不能由程序载荷设置。 */
    readonly control?: NativeExecutionControl
    /** 模型引用并编辑程序时附带的源码只用于复核编辑后的主程序。 */
    readonly sourceAssertion?: string
  }>
}

/** 与本次模型接纳的逻辑任务和运行租约绑定的计划变更。 */
export interface PreparedTaskPlan {
  readonly goalRevision?: number
  readonly plan: TaskPlan
  readonly leaseId: string
}

/** 检查后的候选程序，发布前不改变持久会话状态。 */
export interface PreparedScript {
  /** 历史选择不创建或替换观察程序。 */
  readonly history?: ObservationHistoryRequest
  /** 准入时冻结的任务与授权水位，发布不能按晚到时的任务重新签发。 */
  readonly historyOwner?: string
  /** 修正前原文和实际执行版本在同一发布事务入档。 */
  readonly original?: {
    readonly program: CodeProgramRequest
    readonly version: ScriptProgramVersion
  }
  /** 需要保存的完整候选代码。 */
  readonly program?: CodeProgramRequest
  /** 对应不可变源码版本的谱系。 */
  readonly version?: ScriptProgramVersion
  /** 候选检查回执。 */
  readonly receipt: ScriptControlReceipt
}

/** 传输解码后的原文声明；语义编译对文本与 JSON 完全共用。 */
export interface ScriptProtocolRecord {
  readonly kind: 'blobs' | 'observe' | 'execute'
  readonly args: readonly unknown[]
  body: string
  readonly line?: number
}

/** 单个已发布作业的进程内排队状态。可恢复的状态和回执由任务账本持有。 */
export interface ExecutionTicket {
  readonly lane: 'program' | 'control' | 'wait'
  readonly controller: AbortController
  acquired: boolean
  settled: boolean
}
