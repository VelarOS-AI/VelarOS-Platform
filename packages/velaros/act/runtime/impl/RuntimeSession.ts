import type {
  ActAnswer,
  ActEvent,
  ActInput,
  ActInteraction,
  ActRunEvent,
  ActRunLimits,
  ActRunServiceApi,
  ActRunSnapshot,
  AgentJob,
  AgentSupervisorApi,
} from '@velaros-ai/agent'
import { createActRunService } from '@velaros-ai/agent'
import type {
  ContextCompletionResult,
  ContextContent,
  ContextFeedback,
  ContextInvocationJournalApi,
  ContextRecord,
  ContextRef,
  ContextRuntime,
  ContextStorage,
  ContextViewApi,
  ModelView,
  TaskPlan,
} from '@velaros-ai/context'
import { createContextReference, TaskPlanLimits } from '@velaros-ai/context'
import { createContextRuntime, createContextView } from '@velaros-ai/context'
import { isFalse, isTrue, waitWithSignal } from '@velaros-ai/core'
import { Log } from '@velaros-ai/core'
import { isNull, isUndefined, toNullable, toOptional } from '@velaros-ai/core'
import { isEmpty, isNumber, isString } from '@velaros-ai/core'
import { AppError, createTimeoutError } from '@velaros-ai/core/error'
import { TimerScope } from '@velaros-ai/core/utils/TimerScope'
import type {
  InvocationReceipt,
  ModelDynamicInput,
  ModelImage,
  ModelToolCall,
  ModelToolResult,
  ModelTurnRequest,
  OperationRuntimeApi,
} from '@velaros-ai/kernel'
import { OperationLimits } from '@velaros-ai/kernel'
import type { ModelDriver } from '@velaros-ai/model'
import { modelRequestEncoder } from '@velaros-ai/model'
import type {
  CodeProgramRequest,
  CodeRunnerApi,
  CodeSurfaceOutcome,
  NodeRuntimeLease,
  ScriptPackageDefinition,
} from '@velaros-ai/script'
import {
  CodeSurfaceLimits,
  createKernelScriptSession,
  createNodeCodeRunner,
  nodeRuntimePackages,
  scriptOutputs,
  syncWorkspaceScripts,
} from '@velaros-ai/script'

import { AgentsModuleId } from '../../agents/contract/constants.js'
import {
  ExecutionsModuleId,
  ExecutionWaitLimits,
  GoalLimits,
  ScriptLeaseLimits,
  StoreProjectionLimits,
} from '../../system/contract/constants.js'
import type { ExecutionsPort, SessionMemoryAccess } from '../../system/contract/requires.js'
import type {
  ContextCandidateValidator,
  ProgramCatalogPort,
} from '../../system/contract/requires.js'
import type { StoreSessionApi } from '../../system/impl/StoreSession.js'
import type {
  ExecutionRead,
  ExecutionSnapshot,
  ExecutionWait,
} from '../../system/types/executions.js'
import type { GoalControl, GoalState, GoalUpdate } from '../../system/types/goal.js'
import type { WorkspaceEntry } from '../../system/types/workspace.js'
import {
  DefaultWorkflowDepth,
  ObservationLimits,
  ObservationReuseLimits,
  TaskMaterialLimits,
  WorkflowStages,
} from '../contract/constants.js'
import type {
  SnapshotObservationProvider,
  VelarosContextOptions,
  VelarosRuntimeOptions,
} from '../contract/requires.js'
import type { InstructionAudience, RuntimeInstructionManifest } from '../types/instructions.js'
import type { RuntimeInventory, WorkflowBranch, WorkflowCustomization } from '../types/inventory.js'
import type {
  RuntimeCompletedTask,
  RuntimeNoteContent,
  RuntimeNoteRead,
  RuntimeNoteRetention,
} from '../types/memory.js'
import type { MemoryScopeApi } from '@velaros-ai/velaros/memory'
import {
  memoryStatement,
  projectTopics,
  ruleTopics,
  safeMemoryText,
} from '../utils/memory-consolidation.js'
import type { ContextMemoryPolicy } from '../types/memory.js'
import type {
  ObservationHistoryResult,
  ObservationHistorySelectionReceipt,
} from '../types/observation.js'
import type { NativeExecutionControl } from '../types/native-tools.js'
import type { PreparedScript, ScriptProtocolSubmission } from '../types/program.js'
import type { ScriptRetention } from '../types/results.js'
import type {
  ObservationProbe,
  ObservationRegistration,
  ObservationReuseBaseline,
  RuntimeSubmitOptions,
  ScriptControlIdentity,
  ScriptControlOptions,
  ScriptControlReceipt,
  ScriptDecisionBasis,
  ScriptObservationEdit,
  ScriptProgramVersion,
  ScriptProtocolOptions,
  ScriptReferenceProgram,
  SnapshotObservationBaseline,
  SnapshotObservationCapture,
} from '../types/runtime.js'
import type {
  ScriptExecutionReceipt,
  ScriptObservationProgram,
  ScriptSourceProgram,
  ScriptSubmission,
  ScriptSubmissionReceipt,
} from '../types/session.js'
import type { ActTurnTrace } from '../types/trace.js'
import { memoryFrameTail, memoryPrompt } from '../utils/context-memory.js'
import {
  frameEnvironment,
  projectRoots,
  projectsBound as hasBoundProjects,
} from '../utils/environment.js'
import { executionOutcome } from '../utils/execution-outcome.js'
import { readExecutionOutput } from '../utils/execution-output.js'
import { assembleInstructionManifest } from '../utils/instruction-manifest.js'
import {
  boundedInventory,
  capabilityHints,
  platformWorkflow,
  presentInventory,
  visibleWorkflow,
} from '../utils/inventory.js'
import { checkModelProgram } from '../utils/program-checks.js'
import { diagnosticContext, proposeRepair } from '../utils/program-repair.js'
import { readMaterialField } from '../utils/materials.js'
import {
  activeProtocolGuidance,
  memoryInstructions,
  residentContracts,
  runtimeInstructions,
} from '../utils/model-instructions.js'
import { nativeProtocolRules, nativeToolName } from '../utils/native-protocol.js'
import { nodeRuntimeInstructions } from '../utils/node-instructions.js'
import { selectPreloadedScripts } from '../utils/preloaded-scripts.js'
import {
  recoverScriptSubmission,
  scriptControlIdentity,
  stableProgramJson,
} from '../utils/program-context.js'
import { prompt } from '../utils/prompts.generated.js'
import { failedInvocationRecovery, invocationFeedbackDetails } from '../utils/results.js'
import { controlRunner } from '../utils/script-records.js'
import { protocolConfig, protocolProgramRules, protocolRules } from '../utils/script-protocol.js'
import {
  completeSnapshot,
  observationHistoryRequest,
  observationResultValue,
} from '../utils/snapshot-observation.js'
import { ActRuntimeTuning } from '../utils/tuning.js'
import { workflowSteps } from '../utils/workflow-steps.js'

import type { ContextMemoryApi } from './ContextMemory.js'
import type { AutomaticContextApi } from './AutomaticContext.js'
import { ContextMemory } from './ContextMemory.js'
import { SessionExecutions } from './SessionExecutions.js'
import { ExecutionQueue, type ExecutionQueueApi } from './ExecutionQueue.js'
import { ExecutionProgress, type ExecutionProgressApi } from './ExecutionProgress.js'
import { NativeTurnDecoder } from './NativeTurnDecoder.js'
import type { ProgramContextApi } from './ProgramContext.js'
import { ProgramContext } from './ProgramContext.js'
import type { RecentContextApi } from './RecentContext.js'
import { RecentContext } from './RecentContext.js'
import type { BriefCheckpoint } from '../types/session-brief.js'
import type { RuntimeSessionContext, TaskLedgerOptions } from '../contract/requires.js'
import type { TaskLedger } from '../types/trace.js'
import { bindWorkPlan, historyWork, projectWork, workWake } from '../utils/work-tree.js'
import { readTaskLedger } from '../utils/task-ledger.js'
import {
  deliveredAdvice,
  evaluateRouting,
  routingExecution,
  routingHistory,
} from '../utils/routing-evaluation.js'
import { executionUsage } from '../utils/tool-usage.js'
import type { CachedSelection, ToolAdvice, ToolAdvisorRun } from '../types/tool-advisor.js'
import {
  adviseTools,
  routingCatalog,
  classifyRouting,
  readSelection,
  rememberSelection,
  parseDivision,
  reviewPeers,
  reviewCandidate,
} from '../utils/tool-advisor.js'
import {
  activeText,
  rememberToolRoutes,
  rememberToolUsage,
  toolRoutes,
} from '../utils/tool-routes.js'
import { RuntimeTrace } from './RuntimeTrace.js'
import { ScriptTurnDecoder } from './ScriptTurnDecoder.js'
import type { SessionGoalApi } from './SessionGoal.js'
import { SessionGoal } from './SessionGoal.js'
import { standardModules } from './StandardModules.js'

/** 标准模块持有的源码与结果访问端口。 */
export interface RuntimeSessionAccess extends ContextCandidateValidator {
  /** 与本会话源码归档及当前检查器共用的程序目录。 */
  readonly programCatalog: ProgramCatalogPort
  /** 当前任务的执行读取与定向停止。 */
  readonly executions: ExecutionsPort
  /** 模型与宿主共用的会话目标。 */
  readonly goal: SessionGoalApi
  /** 父运行的取消权，独立于单次脚本调用。 */
  runSignal(): AbortSignal
  /** 当前会话的统一工作区。 */
  readonly memory: ContextMemoryApi
  /** 通过当前 Act 运行发起用户交互。 */
  interact(
    kind: 'input' | 'confirmation',
    message: string,
    signal: AbortSignal,
    detail?: unknown
  ): Promise<unknown>
  /** 当前会话的用户输入归档。 */
  readonly context: ContextRuntime
  /** 主任务或其子任务已经显式操作长期记忆，停止本次自动提案。 */
  explicitMemory(): void
  /** 当前请求阶段由宿主设置。 */
  phase(): 'work' | 'maintenance' | 'finalizing'
  /** 当前主运行的绝对截止时间；纯宿主脚本可未声明。 */
  deadline(): Optional<number>
}

/** 单一职责模型工具复用普通会话，只注入专项阶段、材料边界与结果校验。 */
export interface RuntimeSessionModelTool {
  /** 已通过专项校验的产物可在原生调用执行成功后交付。 */
  deliveryReady?(): boolean
  /** 专项的固定说明（如能力合同），会话内不变，进入系统提示。 */
  readonly instructions?: string
  /** 叶子会话容量预警时直接进入交付阶段。 */
  pressure(): void
  /** 当前模型请求的截止时间。 */
  deadline(): number
  /** 专项执行的绝对期限；模型请求时限不裁剪脚本的执行窗口。 */
  executionDeadline?(): number
  /** 有界工作与最终交付的指令。 */
  phase(): {
    phase: 'work' | 'maintenance' | 'finalizing'
    instructions: string
    promptIds?: readonly string[]
  }
  /** 返回受预算约束的专项运行事实，作为数据进入 runtime 分区。 */
  material?(maxChars: number): unknown
  /** 模型响应接纳后确认原请求中的专项材料，估算和候选编译不计入展示。 */
  acknowledge?(material: unknown): void
  /** 下一轮前检查专项材料状态。 */
  refresh(signal: AbortSignal): Promise<void>
  /** 读取保存脚本时仍遵守当前授权代次。 */
  authorizeReference(ref: ContextRef, signal: AbortSignal): Promise<void>
}

/** 会话由运行时注入的共享实例。 */
export interface RuntimeSessionDependencies {
  /** 当前会话使用的内置模型提示词语言，缺省为英文。 */
  readonly promptLanguage?: 'en' | 'zh'

  /** 历史读取由 Runtime 的存储 owner 接纳、逐次核验根绑定并等待收束，与本会话执行关闭独立。 */
  readHistory<T>(read: () => Promise<T>): Promise<T>
  /** 业务执行深度；专项模型不注入通用任务策略。 */
  readonly executionDepth?: VelarosRuntimeOptions['executionDepth']
  /** 该会话固定的宿主工作流。 */
  readonly workflowCustomization?: WorkflowCustomization
  /** 指令接收方身份；子任务显式指定，专项模型默认 auxiliary。 */
  readonly audience?: InstructionAudience
  /** 显式授权的标准业务执行环境。 */
  readonly node?: VelarosRuntimeOptions['node']
  /** 主会话的可信宿主产品指令；与运行协议一起编译和归档。 */
  readonly instructions?: string
  /** 本会话已授权模块的常驻完整合同或指定导出声明。 */
  readonly residentModules?: VelarosRuntimeOptions['residentModules']
  /** 宿主环境条目；每帧与当地时间一起进 runtime 分区。 */
  readonly environment?: () => Readonly<Record<string, string>>
  /** 当前子运行可按普通文件读取的父任务输入快照入口。 */
  readonly parentTask?: string
  /** 会话全部资源收束后撤回宿主持有的活动句柄。 */
  closed?(): void | Promise<void>
  /** 固定授权的持久状态及订阅交付。 */
  readonly stores?: StoreSessionApi
  /** 主线：回合与墙钟上限到点时封段续跑，而不是结束运行。 */
  readonly renewRuns?: boolean
  /** 仅主会话持有提前准备的历史摘要。 */
  readonly automatic?: AutomaticContextApi
  /** 默认业务子任务的模型上限，用于自动分工之前预留主线与子任务额度。 */
  readonly reviewWorker?: ModelDriver['limits']
  /** 按需绑定当次后台驱动，无容量则跳过。 */
  readonly routingModel?: (signal: AbortSignal) => Promise<ModelDriver | undefined>
  /** 仅将本次会话的授权范围名称投影给工作模型。 */
  readonly memoryAccess?: SessionMemoryAccess
  /** 已有的开场请求领取候选，调度工作流不直接访问私人记忆。 */
  readonly offerMemories?: RuntimeSessionContext['offerMemories']
  /** 仅主会话绑定的项目约定读取口。 */
  readonly projectMemory?: MemoryScopeApi
  /** 宿主是否主动安排了材料整理。 */
  scheduled?(): boolean
  /** 在请求边界调用独立上下文工具。 */
  maintain?(
    input: { reason: 'boundary' | 'pressure' | 'provider'; targetChars: number },
    signal: AbortSignal
  ): Promise<boolean>
  /** 从本次授权模块投影虚拟包，由声明与运行器共同使用。 */
  packages(allowedModules: readonly string[]): readonly ScriptPackageDefinition[]
  /** 读取当前会话的宿主工作分支，随后按实际操作授权筛选。 */
  workflow?(signal: AbortSignal, requiresMain?: true): Promise<readonly WorkflowBranch[]>
  /** 当前宿主范围中的模块；发现、检查和执行共用它。 */
  allowedModules(): readonly string[]
  /** 同一子运行调度器。 */
  readonly agents?: AgentSupervisorApi
  /** 投影策略与协议独立。 */
  readonly memory?: ContextMemoryPolicy
  /** 模型工具共享执行器，注入独立阶段及专项结果校验。 */
  readonly tool?: RuntimeSessionModelTool
  /** 父执行结算前等待模型工具归还预算、关闭会话并释放执行权。 */
  settleModelTools?(executionId: string): Promise<void>

  /** 每帧固定的协议选项。 */
  readonly protocol?: ScriptProtocolOptions
  /** 当前会话的宿主参数读取口。 */
  inputs?(): Readonly<Record<string, unknown>>
  /** 统一调用日志，可按本步查询真实效果。 */
  readonly journal: ContextInvocationJournalApi
  /** 上下文来源、材料配额与维护的宿主配置。 */
  readonly contextOptions?: VelarosContextOptions
  /** 注册本会话的源码与结果访问端口，装配层负责生命周期。 */
  register(access: RuntimeSessionAccess): void
  /** 可选的共享模型驱动。 */
  readonly model?: ModelDriver
  /** 本会话的运行预算。 */
  readonly limits: ActRunLimits
  /** 唯一 Kernel 实例。 */
  readonly kernel: OperationRuntimeApi
  /** 显式隔离运行器。 */
  readonly runner: CodeRunnerApi
  /** 可靠存储连接。 */
  readonly storage: ContextStorage
}

/** 一个会话共享上下文，模型回合有序，执行任务按并发预算运行。 */
export interface VelarosSession {
  /** 读取当前任务模型和调用账本，可显式请求主会话操作明细。 */
  taskLedger(options?: TaskLedgerOptions): Promise<Nullable<TaskLedger>>
  /** 按当前任务的附件 ID 读取上传预览或原图。 */
  readImageAttachment(id: string, original: boolean, signal: AbortSignal): Promise<ModelImage>
  /** 读取已完成逻辑任务的固定材料范围，不启动或恢复模型。 */
  completedTask(): Promise<Nullable<RuntimeCompletedTask>>
  /** 分页列举已固定任务范围内的原始材料。 */
  taskMaterials(task: RuntimeCompletedTask, after?: number): Promise<readonly ContextRecord[]>
  /** 按引用读取任务范围内的原文，不恢复任务。 */
  readTaskMaterial(
    task: RuntimeCompletedTask,
    ref: ContextRef,
    offset?: number,
    limit?: number
  ): Promise<ContextContent>
  /** 与实际请求共用装配结果；返回独立快照。 */
  instructionManifest(): RuntimeInstructionManifest
  /** 当前任务获权的执行读取与停止，和模型能力使用相同端口。 */
  readonly executions: ExecutionsPort
  /** 读取目标生命周期；与执行状态独立。 */
  getGoal(): Promise<Nullable<GoalState>>
  /** 已登记输入的会话中按版本创建或更新目标。 */
  updateGoal(input: GoalUpdate): Promise<GoalState>
  /** 用户侧目标控制，包括保留历史的删除。 */
  controlGoal(input: GoalControl): Promise<GoalState>
  /** 读取当前任务中模型已接纳的计划，用于宿主展示或恢复。 */
  workCheckpoint(): Promise<BriefCheckpoint>
  /** 返回当前计划，不触发新的模型调用。 */
  getPlan(): Promise<Nullable<TaskPlan>>
  /** 任务检查点与证据视图；计划经模型控制协议提交。 */
  readonly view: Omit<ContextViewApi, 'updateCapsule'>
  /** 会话的稳定身份。 */
  readonly id: string
  /** 宿主记录输入、读取原文和投影下一次请求的入口。 */
  readonly context: ContextRuntime
  /** 由共享 Agent 循环处理用户输入、脚本与上下文维护。 */
  submit(
    input: string | ActInput,
    signal?: AbortSignal,
    options?: RuntimeSubmitOptions
  ): AsyncIterable<ActRunEvent>
  /** 运行中追加用户输入，抢占尚未派发的模型响应。 */
  steer(input: string | ActInput): Promise<void>
  /** 回答当前运行的指定交互。 */
  answer(answer: ActAnswer): Promise<void>
  /** 读取持久运行状态。 */
  inspect(): Promise<ActRunSnapshot>
  /** 宿主等待获配空间的新变化；只返回唤醒信号，不自行启动或复活模型任务。 */
  waitForChanges(signal: AbortSignal): Promise<void>
  /** 按事件游标回放真实执行进展。 */
  events(after?: number, limit?: number): Promise<readonly ActEvent[]>
  /** 按 turn 事件身份读取真实请求、原文、调度、回执及下一帧；正文总预算默认一百万 UTF-16 字符。 */
  trace(turnId: string, maxChars?: number): Promise<ActTurnTrace>
  /** 立即取消活动运行。 */
  cancel(): void
  /** 由能力边界发起可等待的用户交互。 */
  request(
    kind: ActInteraction['kind'],
    message: string,
    signal: AbortSignal,
    detail?: unknown
  ): Promise<unknown>
  /** 列举当前任务的工作笔记，含已移出上下文的条目；不调用模型。 */
  listNotes(input?: {
    after?: string
    limit?: number
  }): Promise<{ items: readonly WorkspaceEntry[]; nextAfter: Nullable<string> }>
  /** 按稳定键和版本读取笔记正文，不暴露内部存储封装。 */
  readNote(input: RuntimeNoteRead): Promise<RuntimeNoteContent>
  /** 按版本调整上下文驻留，保留正文、来源与不可变历史。 */
  setNoteResident(input: RuntimeNoteRetention): Promise<WorkspaceEntry>
  /** 统一提交观察更新和本轮执行；先检查全部代码，再发布并执行。 */
  script(
    input: ScriptSubmission,
    signal?: AbortSignal,
    options?: ScriptControlOptions
  ): Promise<ScriptSubmissionReceipt>
  /** 宿主观察便捷调用，转交 script({observe}) 并将拒绝回执转成错误。 */
  observe(
    program: ScriptObservationProgram,
    signal?: AbortSignal,
    options?: ScriptControlOptions
  ): Promise<ObservationRegistration | ObservationHistorySelectionReceipt>
  /** 宿主执行便捷调用，转交 script({execute}) 并将拒绝回执转成错误。 */
  execute(
    program: ScriptSourceProgram | ScriptReferenceProgram,
    turns?: ScriptRetention,
    signal?: AbortSignal,
    options?: ScriptControlOptions
  ): Promise<ScriptExecutionReceipt>
  /** 取消在途程序并释放会话绑定。 */
  close(): Promise<void>
}

export class RuntimeSession implements VelarosSession {
  public async taskLedger(options: TaskLedgerOptions = {}) {
    return this.dependencies.readHistory(() => {
      const trace = new RuntimeTrace(this.id, this.dependencies.storage, this.dependencies.journal)
      return readTaskLedger(
        this.id,
        this.dependencies.storage,
        (q) => trace.page(q),
        this.dependencies.contextOptions?.ledgerDirectory,
        options
      )
    })
  }

  public async completedTask(): Promise<Nullable<RuntimeCompletedTask>> {
    return this.dependencies.readHistory(async () => {
      const state = await this.dependencies.storage.load(this.id)
      const task = state?.task
      if (!state || task?.status !== 'completed' || !task.id) return null
      const after = task.startedSequence ?? 0
      const lease = state.records.findLast(
        (record) => record.title === 'script:lease-state' && record.sequence > after
      )
      const body = lease ? await this.dependencies.storage.get(this.id, lease.objectId) : null
      const completedTurns: unknown = body ? JSON.parse(body).completedTurns : 0
      if (!isNumber(completedTurns) || !Number.isSafeInteger(completedTurns) || completedTurns < 0)
        throw new AppError('VALIDATION', '任务轮次记录无效')
      return {
        sessionId: this.id,
        taskId: task.id,
        after,
        through: state.records.at(-1)?.sequence ?? after,
        completedTurns,
        inputs: task.goals,
        explicitMemory: this.explicitMemory,
      }
    })
  }

  public async taskMaterials(
    task: RuntimeCompletedTask,
    after = task.after
  ): Promise<readonly ContextRecord[]> {
    return this.dependencies.readHistory(async () => {
      if (task.sessionId !== this.id) throw new AppError('VALIDATION', '任务不属于当前会话')
      const cursor = Math.max(after, task.after)
      const { items } = await this.dependencies.storage.records(this.id, {
        after: cursor,
        limit: TaskMaterialLimits.pageItems,
      })
      return items.filter((record) => record.sequence <= task.through)
    })
  }

  public readImageAttachment(
    id: string,
    original: boolean,
    signal: AbortSignal
  ): Promise<ModelImage> {
    return this.memory.readImageAttachment(id, original, signal)
  }

  public async readTaskMaterial(
    task: RuntimeCompletedTask,
    ref: ContextRef,
    offset = 0,
    limit = TaskMaterialLimits.pageChars
  ): Promise<ContextContent> {
    return this.dependencies.readHistory(async () => {
      if (task.sessionId !== this.id || ref.sessionId !== this.id)
        throw new AppError('VALIDATION', '材料不属于当前会话')
      const page = await this.context.read(ref, { offset, limit })
      if (
        page.record.sequence > task.through ||
        (page.record.sequence <= task.after && !task.inputs.some((input) => input.id === ref.id))
      )
        throw new AppError('VALIDATION', '材料不属于指定任务范围')
      return page.record.kind === 'user' ? this.context.readInput(ref, { offset, limit }) : page
    })
  }

  private readonly instructionAssembly: RuntimeInstructionManifest
  public instructionManifest(): RuntimeInstructionManifest {
    return structuredClone(this.instructionAssembly)
  }

  public readonly executions: ExecutionsPort
  private readonly executionProgress: ExecutionProgressApi
  private readonly executionQueue: ExecutionQueueApi
  private readonly registry = new SessionExecutions()
  private acceptedChildren: unknown
  private dispatchedStep?: number
  public readonly context: ContextRuntime
  public readonly view: ContextViewApi
  private readonly config
  private closed = false
  private closing?: Promise<void>
  private readonly lifetime = new AbortController()
  private modelRunning = false
  private frameProjects?: readonly string[]
  private frameBoundProjects = true
  private runDeadline?: number
  private submissionDeadline?: number
  private runController?: AbortController
  /** 本次运行收到的输入（提交与运行中的追加引导）；帧里不在其中的目标来自此前的运行。 */
  private explicitMemory = false
  private conventionTopics: {
    scope: 'user' | 'person' | 'project'
    keys: string[]
    memory: MemoryScopeApi
    delivered?: Map<string, string>
    summary?: { id: string; revision: string; text: string }
  }[] = []
  private readonly runInputs = new Set<string>()
  private readonly routingCache = {
    entries: new Map<string, CachedSelection<ToolAdvice>>(),
    resumeAt: 0,
  }
  private routing: ToolAdvisorRun = { attempted: true }
  private routingInput?: string
  private reviewInput?: string
  private readonly divisionCache = new Map<string, CachedSelection<readonly string[]>>()
  private readonly seenOperations = new Map<string, number>()
  /** 短标记按会话登记，重开句柄也不复用已发出的控制身份。 */
  private static readonly frameMarkerRecordPrefix = 'runtime:frame-marker:'
  private readonly frameMarkers = new Set<string>()
  private frameMarkersReady?: Promise<void>
  private preparedFrameMarker?: string
  /** 本次运行待建立的目标；第一次读取目标之前写入。 */
  private goalSeed?: string
  private contextPhase: 'work' | 'maintenance' | 'finalizing' = 'work'
  private readonly agent?: ActRunServiceApi
  private readonly programs: ProgramContextApi
  private readonly history: RecentContextApi
  private readonly goal: SessionGoalApi
  private readonly memory: ContextMemoryApi
  private readonly controls = new Map<
    string,
    { fingerprint: string; pending: Promise<ScriptSubmissionReceipt> }
  >()
  private controlController?: AbortController
  private expectedObservation: Nullable<string> = null
  // 进程已停止但作业尚未落盘的交接不可见；失败、取消都在作业 finally 丢弃。
  private readonly transfers = new Map<
    string,
    { handoff: boolean; state?: unknown; data?: unknown }
  >()
  private readonly decisionWaiters = new Set<() => void>()
  private decisionRevision = 0
  private readonly decisions = new Map<
    string,
    { revision: number; handoff: boolean; state?: unknown; data?: unknown }
  >()
  private observationResult?: ContextRef
  private observationImages: readonly ModelImage[] = []
  /** 仅当前进程建立的完整成功基线；重启始终先真实采集。 */
  private observationBaseline?: ObservationReuseBaseline
  private snapshotBaseline?: SnapshotObservationBaseline
  private readonly snapshotProviders = new WeakMap<SnapshotObservationProvider, string>()
  /** 超时端口仍未响应取消时，跟踪到收束并禁止再次派发探测。 */
  private pendingObservationProbe?: Promise<ObservationProbe>
  private pendingObservationScope?: Promise<Optional<string>>
  private acceptedDecision?: ScriptDecisionBasis
  private acceptedGoalRevision?: number
  private acceptedWork?: ReturnType<typeof historyWork>
  private readonly executionRunner: CodeRunnerApi
  private readonly promptLanguage: 'en' | 'zh'

  public constructor(
    public readonly id: string,
    private readonly dependencies: RuntimeSessionDependencies
  ) {
    this.promptLanguage = dependencies.promptLanguage ?? 'en'
    this.goal = new SessionGoal(id, dependencies.storage)
    const observation = dependencies.contextOptions?.observation
    if (
      observation &&
      (!Number.isSafeInteger(observation.probeTimeoutMs ?? ObservationReuseLimits.probeTimeoutMs) ||
        (observation.probeTimeoutMs ?? ObservationReuseLimits.probeTimeoutMs) < 1 ||
        (observation.probeTimeoutMs ?? ObservationReuseLimits.probeTimeoutMs) >
          ObservationReuseLimits.maxProbeTimeoutMs ||
        (!isUndefined(observation.maxAgeMs) &&
          (!Number.isSafeInteger(observation.maxAgeMs) || observation.maxAgeMs < 1)))
    )
      throw new AppError('VALIDATION', '观察复用时限超出范围')
    this.executionRunner = dependencies.node
      ? createNodeCodeRunner(dependencies.node)
      : dependencies.runner
    const observationSupport = this.executionRunner.observationSupport?.()
    this.config = protocolConfig(
      this.executionRunner.environment === 'node'
        ? {
            ...dependencies.protocol,
            observationPrograms: isTrue(observationSupport?.available),
            observationUnavailableReason:
              observationSupport?.reason ??
              (!observationSupport
                ? prompt(this.promptLanguage, 'protocol.program.readonly-unsupported')
                : undefined),
            python: this.executionRunner.python === true,
            interpreters: this.executionRunner.interpreters,
            presentation: 'node',
          }
        : observationSupport
          ? {
              ...dependencies.protocol,
              observationPrograms: observationSupport.available,
              observationUnavailableReason: observationSupport.reason,
            }
          : dependencies.protocol
    )
    this.executionQueue = new ExecutionQueue(this.config)
    this.context = createContextRuntime({ sessionId: id, storage: dependencies.storage })
    this.view = createContextView({
      sessionId: id,
      storage: dependencies.storage,
      context: this.context,
      sources: dependencies.contextOptions?.sources ?? [],
      limits: dependencies.contextOptions?.limits,
    })
    this.programs = new ProgramContext(
      id,
      this.context,
      dependencies.storage,
      {
        unchanged: async (bindings, signal) => {
          signal.throwIfAborted()
          for (const binding of bindings) {
            if (!dependencies.allowedModules().includes(binding.moduleId))
              throw new AppError('PERMISSION', '当前会话已失去程序依赖授权')
            if (
              JSON.stringify(dependencies.kernel.bind(id, binding.moduleId)) !==
              JSON.stringify(binding)
            )
              return false
          }
          return true
        },
        validate: async (program, signal) => {
          signal.throwIfAborted()
          const allowedModules = dependencies.allowedModules()
          const script = createKernelScriptSession({
            packages: dependencies.packages(allowedModules),
            allowedModules,
            runtime: dependencies.kernel,
            runner: this.executionRunner,
            sessionId: id,
            executionId: crypto.randomUUID(),
            mode: 'execute',
          })
          const result = script.check(program)
          if (!result.ok)
            throw AppError.withFields('VALIDATION', '程序语法或当前 import 授权检查失败', {
              diagnostics: result.diagnostics,
            })
          return script.dependencies(program)
        },
      },
      this.promptLanguage,
      dependencies.contextOptions?.imageOverview
    )
    this.executionProgress = new ExecutionProgress(this.programs, (error) => {
      // 持久化失败需要主线处理；普通日志不触发业务决策。
      this.registry.fail(error)
    })
    this.executions = {
      read: (input, signal) => this.readExecution(input, signal),
      wait: (input, caller, signal) => this.waitForExecution(input, caller, signal),
      stop: async (input, caller, signal) => {
        signal.throwIfAborted()
        if (input.executionId === caller)
          throw new AppError('VALIDATION', '程序不能停止当前调用自身')
        await this.readExecution(input, signal)
        const controller = this.executionQueue.controller(input.executionId)
        if (controller && !controller.signal.aborted) {
          await this.programs.requestStop(input.executionId)
          controller.abort(new AppError('CANCELLED', '执行已按请求停止'))
        }
        return this.readExecution(input, signal)
      },
    }
    this.history = new RecentContext(
      id,
      this.context,
      dependencies.storage,
      this.promptLanguage,
      dependencies.automatic
    )
    this.memory = new ContextMemory(
      id,
      this.context,
      dependencies.storage,
      this.view,
      this.programs,
      this.history,
      dependencies.memory ?? dependencies.contextOptions?.memory,
      dependencies.journal,
      this.promptLanguage,
      dependencies.automatic?.apply,
      () => this.agent?.beginCompaction()
    )
    const modules = dependencies.allowedModules()
    if (
      dependencies.protocol?.transport === 'tools' &&
      dependencies.model &&
      !dependencies.model.nativeTools
    )
      throw new AppError(
        'UNAVAILABLE',
        '当前模型驱动不支持原生工具，请选择 protocol.transport: "text"'
      )
    const nativeTools =
      this.config.transport === 'tools' && Boolean(dependencies.model?.nativeTools)
    const canFinishText = () => !this.registry.busy() && !dependencies.agents?.pending(id)
    const observe =
      this.config.allowed.includes('observe') && !isFalse(this.config.observationPrograms)
    const snapshotPlans = observe
      ? (dependencies.contextOptions?.snapshots ?? [])
          .filter((provider) => modules.includes(provider.moduleId))
          .map(({ id, plans, moduleId, operation }) => ({
            provider: id,
            plans,
            module: moduleId,
            operation,
          }))
      : []
    const nativeDecoder = () =>
      new NativeTurnDecoder(
        this.config,
        dependencies.inputs?.() ?? {},
        canFinishText,
        !dependencies.tool,
        this.promptLanguage,
        snapshotPlans.length > 0
      )
    const audience = dependencies.audience ?? (dependencies.tool ? 'auxiliary' : 'main')
    const depth = dependencies.executionDepth ?? DefaultWorkflowDepth
    const execute = this.config.allowed.includes('execute')
    const programs = execute || observe
    const steps = !dependencies.tool && programs ? workflowSteps(this.promptLanguage, depth) : {}
    const progressUpdates =
      !dependencies.tool &&
      audience === 'main' &&
      (execute || observe) &&
      dependencies.workflowCustomization?.mode !== 'replace' &&
      isUndefined(dependencies.workflowCustomization?.stages?.orient)
    const canDelegate =
      !dependencies.tool && audience === 'main' && execute && modules.includes(AgentsModuleId)
    const assembly = assembleInstructionManifest([
      {
        id: 'platform.runtime.environment',
        owner: '@velaros-ai/velaros',
        audience,
        source: 'runtime/environment',
        enabled: programs,
        condition: `environment=${this.executionRunner.environment}; modules=${modules.join(',')}`,
        text: `${
          this.executionRunner.environment === 'node'
            ? nodeRuntimeInstructions(
                this.promptLanguage,
                execute && this.executionRunner.python === true,
                execute ? this.executionRunner.interpreters : undefined,
                modules
              )
            : runtimeInstructions({
                modules,
                promptLanguage: this.promptLanguage,
                resident: residentContracts(modules, dependencies.residentModules, (module) =>
                  dependencies.kernel.describe(module)
                ),
                store: Boolean(dependencies.stores),
                observe: this.config.allowed.includes('observe'),
                managed: dependencies.automatic?.apply,
              })
        }`,
      },
      {
        id: 'platform.runtime.workflow',
        owner: '@velaros-ai/velaros',
        audience,
        source: 'runtime/workflow',
        enabled: true,
        condition: dependencies.tool
          ? 'task-frame: specialist workflow'
          : `task-frame: executionDepth=${depth}`,
        text: `\n${[
          ...(programs ? [prompt(this.promptLanguage, 'runtime.workflow.tree')] : []),
          ...memoryInstructions(dependencies.memoryAccess, this.promptLanguage),
          ...WorkflowStages.flatMap((stage) => {
            const configured = dependencies.workflowCustomization?.stages?.[stage]
            if (!isUndefined(configured) || dependencies.workflowCustomization?.mode === 'replace')
              return configured ? [configured] : []
            if (!programs && (stage === 'execute' || stage === 'investigate')) return []
            const rules = [prompt(this.promptLanguage, `runtime.workflow.${stage}`)]
            const step = steps[stage]
            if (step) rules.push(step)
            if (stage === 'orient') {
              if (progressUpdates)
                rules.push(prompt(this.promptLanguage, 'runtime.workflow.progress'))
              if (audience === 'worker')
                rules.push(prompt(this.promptLanguage, 'runtime.workflow.worker'))
              if (!dependencies.tool && execute && depth !== 'low')
                rules.push(
                  prompt(
                    this.promptLanguage,
                    'runtime.workflow.plan',
                    TaskPlanLimits.steps,
                    TaskPlanLimits.titleChars
                  )
                )
            }
            return rules
          }),
        ].join('\n')}`,
      },
      {
        id: 'platform.runtime.program-protocol',
        owner: '@velaros-ai/velaros',
        audience,
        source: 'runtime/script-protocol',
        enabled: true,
        condition: 'program-protocol: resolved session configuration',
        text: `\n\n${protocolProgramRules(this.config, this.promptLanguage)}`,
      },
      {
        id: 'platform.runtime.transport-protocol',
        owner: '@velaros-ai/velaros',
        audience,
        source: 'runtime/transport-protocol',
        enabled: true,
        condition: `nativeTools=${nativeTools}`,
        text: `\n${(nativeTools ? nativeProtocolRules : protocolRules)(this.config, this.promptLanguage, snapshotPlans.length > 0)}`,
      },
      ...(canDelegate &&
      dependencies.workflowCustomization?.mode !== 'replace' &&
      isUndefined(dependencies.workflowCustomization?.stages?.execute)
        ? [
            {
              id: 'platform.runtime.delegation',
              owner: '@velaros-ai/velaros',
              audience,
              source: 'runtime/workflow',
              enabled: true,
              condition: 'main with authorized agents and default execute stage',
              text: '\n' + prompt(this.promptLanguage, 'runtime.workflow.delegation-default'),
            } as const,
          ]
        : []),
      {
        id: 'platform.runtime.snapshot-plans',
        owner: '@velaros-ai/velaros',
        audience,
        source: 'runtime/snapshot-plans',
        enabled: snapshotPlans.length > 0,
        condition: 'snapshot-plans: authorized observation programs and resolved providers',
        text: snapshotPlans.length ? `\n${JSON.stringify({ snapshotPlans })}` : '',
      },
      {
        id: 'platform.runtime.specialized',
        owner: '@velaros-ai/velaros',
        audience,
        source: 'runtime/model-tool',
        enabled: Boolean(dependencies.tool?.instructions),
        condition: 'Boolean(dependencies.tool?.instructions)',
        text: `${dependencies.tool?.instructions ? `\n${dependencies.tool.instructions}` : ''}`,
      },
      {
        id: 'platform.runtime.host',
        owner: 'host',
        audience,
        source: 'host/instructions',
        enabled: Boolean(dependencies.instructions?.trim()),
        condition: 'Boolean(dependencies.instructions?.trim())',
        text: `${
          dependencies.instructions?.trim()
            ? prompt(this.promptLanguage, 'runtime.host.instructions', dependencies.instructions)
            : ''
        }`,
      },
    ])
    this.instructionAssembly = { ...assembly, language: this.promptLanguage }
    const instructions = assembly.text
    dependencies.register({
      recoveryChars: dependencies.limits.recoveryChars,
      validateCandidate: async (frame, signal) => {
        signal.throwIfAborted()
        if (!dependencies.model) return
        await this.restoreFrameMarkers(signal)
        const decoder = nativeTools
          ? nativeDecoder()
          : new ScriptTurnDecoder(
              this.createFrameMarker(),
              this.config,
              dependencies.inputs?.() ?? {},
              undefined,
              true,
              this.promptLanguage
            )
        const candidate = JSON.parse(frame.body)
        if (this.executionRunner.environment === 'node') candidate.presentation = 'node'
        const body = JSON.stringify(candidate)
        // 与主循环同一布局：固定语法在系统前缀，当前控制身份和示例在帧尾
        const request: ModelTurnRequest = {
          promptLanguage: this.promptLanguage,
          instructions,
          materials: [
            {
              ref: candidate.id,
              origin: 'runtime-view',
              text: body,
              totalChars: body.length,
            },
          ],
          compiledPrompt: memoryPrompt(body, undefined, this.promptLanguage),
          dynamic: memoryFrameTail(body, this.promptLanguage).dynamic,
          protocol: decoder.instructions,
          history: frame.history,
          images: frame.images,
          response: 'response' in decoder ? decoder.response : { type: 'text' },
          mode: 'work',
          outputTokens: Math.min(
            dependencies.limits.outputTokens,
            dependencies.model.limits.outputTokens
          ),
        }
        if (!this.agent) throw new AppError('UNAVAILABLE', '上下文验收需要模型运行服务')
        await this.agent.validateContext(request, signal)
      },
      context: this.context,
      runSignal: () => {
        if (!this.runController) throw new AppError('UNAVAILABLE', '需要活动模型运行')
        return this.runController.signal
      },
      memory: this.memory,
      programCatalog: this.programs.catalog,
      executions: this.executions,
      goal: this.goal,
      explicitMemory: () => {
        this.explicitMemory = true
        this.conventionTopics = []
      },
      phase: () => this.contextPhase,
      interact: (kind, message, signal, detail) => this.request(kind, message, signal, detail),
      deadline: () => {
        const execution = this.executionDeadline()
        return isUndefined(this.runDeadline)
          ? execution
          : Math.min(this.runDeadline, execution ?? this.runDeadline)
      },
    })
    // 宿主主动安排的材料处理独立于自动历史整理，普通轮不读请求账本。
    const maintain: RuntimeSessionDependencies['maintain'] = async (input, signal) => {
      if (!dependencies.maintain || (input.reason === 'boundary' && !dependencies.scheduled?.()))
        return false
      // 主请求无法准入时撤回后台工作，紧急整理在同一父预算内独占运行。
      await dependencies.automatic?.stop()
      if (input.reason === 'boundary') await this.memory.fold('organize', input.targetChars, signal)
      const finish = this.agent?.beginCompaction()
      let published = false
      try {
        published = await dependencies.maintain(input, signal)
        return published
      } finally {
        finish?.(published)
      }
    }
    if (dependencies.model)
      this.agent = createActRunService({
        progressUpdates,
        sessionId: id,
        storage: dependencies.storage,
        view: this.view,
        context: this.context,
        model: dependencies.model,
        limits: dependencies.limits,
        instructions,
        promptLanguage: this.promptLanguage,
        protocol: {
          open: () => {
            if (nativeTools) return nativeDecoder()
            if (!this.preparedFrameMarker) throw new AppError('INVARIANT', '本帧控制身份尚未登记')
            return new ScriptTurnDecoder(
              this.preparedFrameMarker,
              this.config,
              dependencies.inputs?.() ?? {},
              () => !this.registry.busy() && !dependencies.agents?.pending(id),
              !dependencies.tool,
              this.promptLanguage
            )
          },
        },
        execution: {
          pending: () => this.registry.busy() || Boolean(dependencies.agents?.pending(id)),
          wait: (signal) => this.waitExecution(signal),
          stop: async () => {
            try {
              await dependencies.agents?.cancelParent(id)
            } finally {
              await this.registry.stopPrograms()
            }
          },
          invoke: (input, signal, acceptedTurnId, calls, waitSignal) =>
            this.invokeBatch(
              input as ScriptProtocolSubmission,
              signal,
              acceptedTurnId,
              calls,
              waitSignal
            ),
        },
        frames: {
          deliveryReady: () => !this.hasDecision() && Boolean(dependencies.tool?.deliveryReady?.()),
          managesHistory: dependencies.automatic?.apply,
          prepareHistory: dependencies.automatic
            ? (status, segment, signal, forecast) =>
                dependencies.automatic!.schedule(
                  this.history,
                  status,
                  segment,
                  signal,
                  forecast,
                  this.acceptedWork && {
                    ...this.acceptedWork,
                    busy:
                      this.acceptedWork.busy ||
                      this.hasDecision() ||
                      this.registry.busy() ||
                      Boolean(dependencies.agents?.pending(id)) ||
                      Boolean(status.stall || status.overload),
                  }
                )
            : undefined,
          maintain: dependencies.maintain ? maintain : undefined,
          fold: (reason, maxChars, signal) => this.memory.fold(reason, maxChars, signal),
          retire: (signal) => this.memory.retire(signal),
          renew: dependencies.renewRuns
            ? async (maxChars, signal) => {
                this.runDeadline = Date.now() + dependencies.limits.timeoutMs
                await this.memory.fold('renew', maxChars, signal)
              }
            : undefined,
          boundary: (signal) => this.memory.boundary(signal),
          pressure: dependencies.tool ? () => dependencies.tool!.pressure() : undefined,
          policy: dependencies.contextOptions?.policy,
          setPhase: (phase) => {
            this.contextPhase = phase
          },
          mode: 'partitioned',
          deadline: dependencies.tool ? () => dependencies.tool!.deadline() : undefined,
          phase: () => dependencies.tool?.phase() ?? { phase: 'work', instructions: '' },
          end: async (status) => {
            if (!dependencies.tool && (status === 'completed' || status === 'cancelled'))
              await this.programs.endTask()
          },
          prepare: async (signal, interrupt, hasInput) => {
            const review = this.reviewInput
            this.reviewInput = undefined
            if (review && !hasInput && !interrupt?.aborted) {
              try {
                await this.prepareReview(
                  review,
                  interrupt ? AbortSignal.any([signal, interrupt]) : signal
                )
              } catch (error) {
                signal.throwIfAborted()
                if (!interrupt?.aborted) throw error
              }
            }
            await this.restoreFrameMarkers(signal)
            this.preparedFrameMarker = this.createFrameMarker()
            await this.context.append(
              {
                kind: 'audit',
                title: `${RuntimeSession.frameMarkerRecordPrefix}${this.preparedFrameMarker}`,
                body: this.preparedFrameMarker,
              },
              signal
            )
            await this.prepareObservation(signal)
            // 仅成功准备产生可关联快照；修复请求复用本次返回值，不查询最新记录。
            const manifest = await this.context.append(
              {
                kind: 'audit',
                title: 'runtime:instruction-manifest',
                body: JSON.stringify(this.instructionAssembly),
              },
              signal
            )
            return { sources: [manifest.ref] }
          },
          visibleExecutions: async () => {
            const state = await this.programs.state()
            return state.leases
              .filter(
                (item) => item.task || item.segment || item.expiresAfter > state.completedTurns
              )
              .map((item) => item.executionId)
          },
          stageDynamicExchange: (ref, signal) => this.programs.stageDynamicExchange(ref, signal),
          beginFrame: (view, signal, maxChars) =>
            this.beginFrame(view, signal, maxChars, nativeTools),
          acknowledge: (request, signal) => this.acknowledge(request, signal),
          completion: async (request, signal, claim) => {
            const goal = dependencies.tool ? null : await this.goal.get(signal)
            const active = goal?.status === 'active' ? goal : null
            if (active && !claim)
              return {
                completed: false,
                reason:
                  request.response.type === 'tools'
                    ? prompt(this.promptLanguage, 'frame.goal.blocked-native')
                    : prompt(this.promptLanguage, 'frame.goal.blocked-text'),
                recovery: 'repair',
              }
            const delivered = JSON.parse(
              request.materials.findLast((item) => item.origin === 'runtime-view')!.text
            ).partitions.runtime
            // 完成依据只能核销模型看到的那一版目标。之后的并发变化由完成事务再次核对。
            if (active && delivered.goal?.revision !== active.revision)
              return {
                completed: false,
                reason: 'GOAL_CHANGED: 目标已变化，请按新目标决定是否收尾',
                recovery: 'refresh',
              }
            const frameBasis = delivered.decision as ScriptDecisionBasis
            const basis =
              this.acceptedDecision?.frameId === frameBasis.frameId
                ? this.acceptedDecision
                : frameBasis
            // 只读模型工具可随时交付带缺口的成果；证据及补丁仍由专项发布器校验。
            if (basis.missing?.length && !dependencies.tool)
              return {
                completed: false,
                reason: 'CONTEXT_REQUIRED',
                recovery: 'repair',
              }
            // 收尾不再按读到的版本核对（ADR 0025）：读完之后世界变了，模型要不要重看由它自己判断。
            // 领域核查通过后，任务、目标与报告在同一存储 CAS 发布。
            if (active && claim) return this.completeGoal(active, claim, signal)
            return undefined
          },
          needsRefresh: async (request) => {
            this.registry.assertHealthy()
            if (this.hasDecision()) return true
            if (await dependencies.stores?.pending()) return true
            if (dependencies.tool) return false
            const frame = JSON.parse(
              request.materials.findLast((item) => item.origin === 'runtime-view')!.text
            )
            if (dependencies.scheduled?.()) return true
            // 最后一个子任务可能在主模型生成答复时交付。以本帧读到的同一批持久记录为界，避免直接收尾。
            const revision = frame.partitions.runtime.programFrame.childrenRevision
            if (
              revision &&
              dependencies.agents &&
              frame.partitions.runtime.children?.some(
                (child: AgentJob) => child.status === 'running' || child.status === 'waiting'
              )
            ) {
              const latest = await dependencies.storage.selectSnapshot(id, [
                { titlePrefix: 'act:child:', latest: true },
              ])
              if ((latest?.records[0]?.sequence ?? 0) > revision) return true
            }
            const state = await this.programs.state()
            if (state.pendingObservationHistory || state.pendingDynamicExchanges?.length)
              return true
            return (
              (state.resultsRevision ?? 0) !==
                frame.partitions.runtime.programFrame.resultsRevision ||
              toNullable(frame.partitions.observation.sourceRef) !== toNullable(state.observation)
            )
          },
        },
      })
  }

  /** 只读身份索引，不恢复完整模型请求；候选验收不得写入正式状态。 */
  private async restoreFrameMarkers(signal: AbortSignal): Promise<void> {
    this.frameMarkersReady ??= (async () => {
      const storage = this.dependencies.storage
      const snapshot = await storage.selectSnapshot(this.id, [
        { titlePrefix: RuntimeSession.frameMarkerRecordPrefix, kind: 'audit' },
      ])
      for (const record of snapshot?.records ?? [])
        if (
          record.kind === 'audit' &&
          record.title.startsWith(RuntimeSession.frameMarkerRecordPrefix)
        )
          this.frameMarkers.add(record.title.slice(RuntimeSession.frameMarkerRecordPrefix.length))
    })()
    await this.frameMarkersReady
    signal.throwIfAborted()
  }

  /** 每帧随机取样，短前缀冲突才延长；解析始终逐字核对整段身份。 */
  private createFrameMarker(): string {
    const value = Array.from(crypto.getRandomValues(new Uint32Array(4)), (word) =>
      word.toString(16).padStart(ActRuntimeTuning.frameMarkerChars, '0')
    ).join('')
    for (let length = ActRuntimeTuning.frameMarkerChars; length <= value.length; length++) {
      const marker = `${this.config.markerPrefix}${value.slice(0, length)}`
      if (this.frameMarkers.has(marker)) continue
      this.frameMarkers.add(marker)
      return marker
    }
    throw new AppError('CONFLICT', '随机帧控制身份持续冲突')
  }

  /** 任务与目标收尾一起提交；前置条件不满足、取消或目标变化时保持原目标。 */
  private async completeGoal(
    goal: GoalState,
    reason: string,
    signal: AbortSignal
  ): Promise<Optional<ContextCompletionResult>> {
    try {
      return await this.view.complete(signal, this.goal.completion(goal, reason))
    } catch (error) {
      if ((error as { code?: string }).code !== 'GOAL_CONFLICT') throw error
      return {
        completed: false,
        reason: 'GOAL_CHANGED: 目标刚被改动，请按最新目标状态决定是否收尾',
        recovery: 'refresh',
      }
    }
  }

  /** 目标模式首帧之前建立目标；已有推进中、暂停或受阻的目标时保持原样。 */
  private async seedGoal(objective: string, signal: AbortSignal): Promise<void> {
    this.goalSeed = undefined
    const current = await this.goal.get(signal)
    if (current && !['complete', 'cancelled', 'removed'].includes(current.status)) return
    await this.goal.seed(objective, current?.revision ?? 0, signal)
  }

  /** 每次模型请求重新读授权和依赖事实，首帧无需执行探索脚本。 */
  private async inventory(
    signal: AbortSignal,
    version?: (value: string) => void,
    requiresMain?: true,
    guidance: readonly WorkflowBranch[] = []
  ): Promise<RuntimeInventory> {
    let packages: RuntimeInventory['packages'] = []
    let skills: RuntimeInventory['skills'] = []
    let npm: RuntimeInventory['npm']
    const node = this.dependencies.node
    let lease: NodeRuntimeLease | undefined
    if (node) {
      try {
        lease = await node.acquireRuntime?.(signal)
        signal.throwIfAborted()
        const runtime = lease?.environment ?? node.runtime
        version?.(scriptOutputs.hash(toNullable(runtime)))
        npm = { environment: runtime?.id ?? 'base' }
        const installed = new Map(
          [
            ...nodeRuntimePackages.defaults(node.packageDirectory),
            ...(runtime?.packages ?? []),
          ].map((pkg) => [pkg.name, pkg] as const)
        )
        packages = nodeRuntimePackages.references([...installed.values()]).map((pkg) => ({
          name: pkg.name,
          runtimeImport: pkg.runtimeImport,
          fallbackVersion: pkg.version,
          skill: pkg.skill,
          error: pkg.error && `${pkg.error.code}: ${pkg.error.message}`,
        }))
        skills = (runtime?.skills ?? []).map(({ name, version, description }) => ({
          name,
          version,
          description,
        }))
      } catch (error) {
        signal.throwIfAborted()
        Log.tag('ActRuntime').caught('读取环境索引失败，保留能力入口和诊断', error)
        npm = { error: error instanceof Error ? error.message : String(error) }
      } finally {
        try {
          await lease?.release()
        } catch (error) {
          Log.tag('ActRuntime').caught('环境索引读取租约待回收', error)
        }
      }
    }
    const custom = this.dependencies.workflowCustomization
    const replacing = custom?.mode === 'replace'
    const registered = replacing ? [] : await this.dependencies.workflow?.(signal, requiresMain)
    const allowedModules = this.dependencies.allowedModules()
    const execute = this.config.allowed.includes('execute')
    const observe =
      this.config.allowed.includes('observe') && !isFalse(this.config.observationPrograms)
    const modes: Array<'execute' | 'observe'> = []
    if (execute) modes.push('execute')
    if (observe) modes.push('observe')
    const capabilities = capabilityHints(
      allowedModules.map((module) => this.dependencies.kernel.describe(module)),
      this.dependencies.packages(allowedModules),
      modes
    )
    const depth = this.dependencies.tool ? undefined : this.dependencies.executionDepth
    const routes = new Map<string, WorkflowBranch & { live?: true }>()
    if (!replacing) {
      for (const branch of platformWorkflow(
        this.promptLanguage,
        packages,
        {
          execute,
          observe,
          node: this.executionRunner.environment === 'node',
          projectsBound: this.frameBoundProjects,
          bash: this.executionRunner.interpreters?.includes('bash'),
        },
        depth
      ))
        routes.set(branch.id, branch)
      for (const branch of guidance) routes.set(branch.id, { ...branch, live: true })
      for (const branch of registered ?? []) routes.set(branch.id, { ...branch, live: true })
    }
    for (const id of custom?.omitBranches ?? []) routes.delete(id)
    for (const branch of custom?.branches ?? []) routes.set(branch.id, branch)
    const branches = visibleWorkflow([...routes.values()], capabilities)
    const liveBranches = branches.filter((branch) => branch.live)
    return {
      capabilities,
      packages,
      skills,
      branches,
      npm,
      totals: {
        capabilities: capabilities.length,
        packages: packages.length,
        skills: skills.length,
        branches: branches.length,
        liveBranches: liveBranches.length || undefined,
      },
    }
  }

  private executionDeadline(): Optional<number> {
    const parent =
      this.dependencies.tool?.executionDeadline?.() ??
      this.dependencies.tool?.deadline() ??
      (this.dependencies.renewRuns ? undefined : this.runDeadline)
    return isUndefined(this.submissionDeadline)
      ? parent
      : Math.min(this.submissionDeadline, parent ?? this.submissionDeadline)
  }

  private async observationScopeToken(signal: AbortSignal): Promise<Optional<string>> {
    const options = this.dependencies.contextOptions?.observation
    if (!options || this.pendingObservationScope) return undefined
    const timers = new TimerScope({ name: 'RuntimeSession.observationScope' })
    try {
      const scope = await timers.withTimeout(
        options.probeTimeoutMs ?? ObservationReuseLimits.probeTimeoutMs,
        (currentSignal) => {
          const pending = this.registry.trackHostOperation(
            Promise.resolve().then(() => options.scope(this.id, currentSignal))
          )
          this.pendingObservationScope = pending
          return pending.finally(() => {
            if (this.pendingObservationScope === pending) this.pendingObservationScope = undefined
          })
        },
        { signal: AbortSignal.any([signal, this.lifetime.signal]) }
      )
      return isString(scope) &&
        scope.length > 0 &&
        scope.length <= ObservationReuseLimits.identityChars
        ? scope
        : undefined
    } catch (error) {
      signal.throwIfAborted()
      this.lifetime.signal.throwIfAborted()
      Log.tag('ActRuntime').debug('观察权限代次未知，历史不获得额外授权', { error })
      return undefined
    } finally {
    }
  }

  private async observationScope(signal: AbortSignal): Promise<Optional<string>> {
    const hostScope = await this.observationScopeToken(signal)
    if (this.dependencies.contextOptions?.observation && isUndefined(hostScope)) return undefined
    const selected = await this.dependencies.storage.selectSnapshot(this.id, [
      { title: 'search:history-reset', latest: true },
    ])
    const modules = [...this.dependencies.allowedModules()]
      .sort()
      .map((id) => this.dependencies.kernel.bind(this.id, id))
    signal.throwIfAborted()
    return scriptOutputs.hash({
      sessionId: this.id,
      taskId: selected?.metadata.task?.id,
      taskStarted: selected?.metadata.task?.startedSequence,
      reset: selected?.records[0]?.sequence ?? 0,
      modules,
      hostScope,
    })
  }

  private async observationHistory(
    signal: AbortSignal
  ): Promise<ObservationHistoryResult | undefined> {
    const pending = (await this.programs.state()).pendingObservationHistory
    if (!pending) return undefined
    const request = observationHistoryRequest(pending.request)
    try {
      const scope = await this.observationScope(signal)
      if (isUndefined(scope)) {
        const result: ObservationHistoryResult = {
          kind: 'unavailable',
          reason: 'UNKNOWN_SCOPE',
        }
        if (request.kind === 'read') Object.assign(result, { snapshotId: request.snapshotId })
        return result
      }
      if (request.kind === 'list') {
        const result = await this.programs.listObservationSnapshots(request, scope, signal)
        if (scope !== (await this.observationScope(signal)))
          throw new AppError('PERMISSION', '读取期间观察授权已经变化')
        return result
      }
      const snapshot = await this.programs.readObservationSnapshot(
        request.snapshotId,
        scope,
        signal
      )
      const locator = snapshot.content.locator
      const ref = locator.kind === 'capture' ? locator.captureRef : locator.resultRef
      const archived = await this.context.read(ref, { limit: 1 })
      const raw = await this.dependencies.storage.get(this.id, archived.record.objectId)
      if (isNull(raw)) throw new AppError('NOT_FOUND', '观察原始记录不可用')
      const saved = JSON.parse(raw)
      if (
        saved.mode !== 'observe' ||
        archived.record.title !== `script:${saved.executionId}:result`
      )
        throw new AppError('PERMISSION', '观察历史正文来源无效')
      let value: unknown
      if (locator.kind === 'capture') {
        if (saved.kind !== 'snapshot-capture' || saved.invocationId !== locator.invocationId)
          throw new AppError('PERMISSION', '观察捕获引用与权威调用不一致')
        const record = await this.dependencies.journal.read(this.id, locator.invocationId)
        if (!record?.receipt || record.phase !== 'settled')
          throw new AppError('UNAVAILABLE', '观察捕获尚无完整权威回执')
        if (
          record.prepared.sessionId !== this.id ||
          record.prepared.executionId !== saved.executionId ||
          record.prepared.id !== locator.invocationId ||
          JSON.stringify(record.receipt.invocation) !== JSON.stringify(record.prepared) ||
          !this.dependencies.allowedModules().includes(record.prepared.binding.moduleId) ||
          JSON.stringify(
            this.dependencies.kernel.bind(this.id, record.prepared.binding.moduleId)
          ) !== JSON.stringify(record.prepared.binding) ||
          record.prepared.mode !== 'observe' ||
          record.receipt.outcome !== 'succeeded' ||
          record.receipt.effect !== 'none' ||
          !record.receipt.observation?.completed
        )
          throw new AppError('PERMISSION', '观察捕获调用归属或完整性无效')
        value = completeSnapshot(record.receipt.value).value
      } else value = observationResultValue(saved)
      if (scriptOutputs.hash(value) !== snapshot.content.fingerprint)
        throw new AppError('UNAVAILABLE', '观察历史正文与内容指纹不一致')
      if (scope !== (await this.observationScope(signal)))
        throw new AppError('PERMISSION', '读取期间观察授权已经变化')
      const text = JSON.stringify(value)
      if (isUndefined(text)) throw new AppError('UNAVAILABLE', '观察历史正文不可序列化')
      const pointer = request.pointer ?? ''
      const offset = request.offset ?? 0
      const limit = request.limit ?? ObservationLimits.defaultReadChars
      if (offset > text.length && isEmpty(pointer))
        throw new AppError('VALIDATION', '观察读取偏移超出正文')
      const page = isEmpty(pointer)
        ? { text: text.slice(offset, offset + limit), offset, totalChars: text.length }
        : readMaterialField(text, pointer, offset, limit)
      return {
        kind: 'read',
        snapshot: snapshot.summary,
        pointer,
        ...page,
        nextOffset:
          page.offset + page.text.length < page.totalChars ? page.offset + page.text.length : null,
      }
    } catch (error) {
      signal.throwIfAborted()
      if (
        !(error instanceof AppError) ||
        !['NOT_FOUND', 'PERMISSION', 'UNAVAILABLE', 'LIMIT'].includes(error.code)
      )
        throw error
      const result: ObservationHistoryResult = {
        kind: 'unavailable',
        reason: error.code,
      }
      if (request.kind === 'read') Object.assign(result, { snapshotId: request.snapshotId })
      return result
    }
  }

  /** 开场判断合并本地记忆，未调度时沿用本地召回。专用工具、子会话、云端口不继承偏好。 */
  private recallTopics(text: string) {
    const targets: typeof this.conventionTopics = []
    if (this.dependencies.tool || this.dependencies.audience === 'worker' || !text.trim())
      return targets
    const project = this.dependencies.projectMemory
    const scopes: typeof targets = []
    if (project && (!project.automation || project.automation.kind === 'project'))
      scopes.push({ scope: 'project', memory: project, keys: [] })
    for (const scope of ['user', 'person'] as const) {
      const port = this.dependencies.memoryAccess?.scopes[scope]
      if (!port || ('explicitRecall' in port && port.explicitRecall)) continue
      const memory =
        'readConvention' in port ? port : 'automatic' in port ? port.automatic : undefined
      if (memory?.automation?.kind === scope) scopes.push({ scope, memory, keys: [] })
    }
    // 只在宿主原本就要做开场判断时加载。未选择任何项是有效结果，不能再叠加关键词命中。
    if (
      scopes.length &&
      this.dependencies.offerMemories?.(async (signal) => {
        const lists = await Promise.all(
          scopes.map(async (target) => {
            if (!target.memory.automation || this.conventionTopics !== targets) return []
            try {
              const entries = await target.memory.list(signal, 'recent')
              return entries
                .filter(
                  (entry) =>
                    safeMemoryText(entry.content) &&
                    (!entry.validity || entry.validity === 'manual' || entry.validity === 'active')
                )
                .map(({ id, revision, content }, rank) => ({
                  target,
                  id,
                  revision,
                  text: content,
                  rank,
                }))
            } catch (error) {
              signal.throwIfAborted()
              Log.tag('ActRuntime').debug('无法加载开场记忆', error)
              return []
            }
          })
        )
        // 按各库内的时间排名交错排列，缩减材料时保留各范围的新条目。
        const choices = lists.flat().sort((a, b) => a.rank - b.rank)
        return {
          items: choices.map(({ target, text }) => ({ scope: target.scope, text })),
          select: (indices, text) => {
            if (
              signal.aborted ||
              this.conventionTopics !== targets ||
              targets.length ||
              !safeMemoryText(text, 'summary')
            )
              return
            const sources = []
            for (const index of new Set(indices)) {
              const choice = choices[index]
              if (!choice || !Number.isInteger(index) || sources.length === 4) return
              sources.push(choice)
            }
            if (
              !sources.length ||
              sources.filter(({ target }) => target.scope === 'project').length > 3
            )
              return
            const summary = {
              id: 'summary',
              revision: scriptOutputs.hash([
                text,
                sources.map(({ target, id, revision }) => [target.scope, id, revision]),
              ]),
              text,
            }
            for (const { target, id, revision } of sources) {
              if (!target.delivered) {
                target.summary = summary
                target.delivered = new Map()
                targets.push(target)
              }
              target.delivered.set(id, revision)
              if (id.startsWith('auto-')) target.keys.push(id)
            }
          },
        }
      })
    )
      return targets
    for (const target of scopes) {
      target.keys =
        target.scope === 'project'
          ? [
              ...projectTopics(text),
              ...ruleTopics(text, 'project', !!target.memory.automation),
            ].slice(0, 8)
          : ruleTopics(text, target.scope)
      if (target.keys.length) targets.push(target)
    }
    return targets
  }

  private async readConventions(signal: AbortSignal) {
    const entries = []
    const topics = this.conventionTopics
    const summary = topics[0]?.summary
    for (const { scope, keys, memory, delivered } of topics) {
      const skip = (error: unknown) => {
        signal.throwIfAborted()
        Log.tag('ActRuntime').debug('跳过不可读的本地约定', error)
        return []
      }
      const manualIds = delivered && [...delivered.keys()].filter((id) => !id.startsWith('auto-'))
      const manual =
        memory.automation && (!manualIds || manualIds.length)
          ? memory.list(signal, manualIds ?? true).catch(skip)
          : []
      const automatic = keys
        .filter((key) => !delivered || delivered.has(key))
        .map(async (key) => {
          try {
            const entry = await memory.readConvention(key, signal)
            return entry?.id === key ? [entry] : []
          } catch (error) {
            return skip(error)
          }
        })
      // 手动保存的短偏好优先，同一范围的同一主题只交付一次。自动条目必须通过状态校验。
      const used = new Set<string>()
      const [saved, ...rules] = await Promise.all([manual, ...automatic])
      signal.throwIfAborted()
      for (const entry of [
        ...saved.filter((item) => !item.id.startsWith('auto-')),
        ...rules.flat(),
      ]) {
        const { id, content, revision } = entry
        if (delivered && delivered.get(id) !== revision) continue
        const manualEntry = !id.startsWith('auto-')
        // 自动版本已由存储检查状态及正文版本，无需再通过旧版写入分类器。
        let key: Optional<string> = id
        if (!summary && (manualEntry || entry.validity !== 'active')) {
          const original = memoryStatement(content, scope, manualEntry)
          if (!original || original.withdraw || (manualEntry && original.correction)) continue
          const topics = original.topics?.map((topic) => 'auto-rule-' + topic) ?? [original.id]
          key = manualEntry
            ? keys.find((topic) => topics.includes(topic))
            : topics.includes(id)
              ? id
              : undefined
        }
        if (!key || used.has(key)) continue
        used.add(key)
        entries.push({ id: scope + ':' + id, revision, text: content })
        if (entries.length === 4 || (scope === 'project' && used.size === 3)) break
      }
      if (entries.length === 4) break
    }
    if (this.conventionTopics !== topics) return undefined
    if (summary) {
      // 不能从摘要中可靠地剔除单个失效来源。整组版本都仍有效才交付，绝不回退到原文。
      const expected = topics.reduce((count, topic) => count + (topic.delivered?.size ?? 0), 0)
      return entries.length === expected ? [summary] : undefined
    }
    return entries.length ? entries : undefined
  }

  /** 首次业务观察前至多派出一项核查。重投影、压缩、续跑和子会话均不触发。 */
  private async prepareReview(text: string, signal: AbortSignal) {
    const {
      routingModel,
      reviewWorker,
      model,
      agents,
      contextOptions,
      workflowCustomization,
      kernel,
    } = this.dependencies
    const policy = contextOptions?.maintenance
    if (
      !routingModel ||
      !reviewWorker ||
      !model ||
      !agents ||
      policy === false ||
      policy?.routing === false ||
      workflowCustomization?.mode === 'replace' ||
      !isUndefined(workflowCustomization?.stages?.execute) ||
      workflowCustomization?.omitBranches?.includes('platform/delegate-subtask') ||
      !this.config.allowed.includes('execute') ||
      !this.dependencies.allowedModules().includes(AgentsModuleId) ||
      !reviewCandidate(text) ||
      this.routing.attempted ||
      agents.pending(this.id) ||
      this.registry.busy() ||
      this.hasDecision()
    )
      return
    const timeoutMs = Math.min(
      policy?.routing?.timeoutMs ?? ActRuntimeTuning.routingTimeoutMs,
      ActRuntimeTuning.routingTimeoutMs
    )
    if (
      (this.executionDeadline() ?? Infinity) - Date.now() <=
      timeoutMs + ActRuntimeTuning.routingReserveMs
    )
      return
    const task = await this.view.inspect()
    if (
      !task?.id ||
      task.plan ||
      task.goals.length !== 1 ||
      !this.runInputs.has(task.goals[0]!.id) ||
      task.usage.mainCalls ||
      (
        await this.dependencies.storage.selectSnapshot(this.id, [
          {
            titlePrefix: 'act:child:',
            after: task.startedSequence ?? 0,
            latest: true,
          },
        ])
      )?.records.length
    )
      return
    const limits = contextOptions?.limits
    const reserveForMain =
      model.limits.inputTokens +
      model.limits.outputTokens +
      reviewWorker.inputTokens +
      reviewWorker.outputTokens
    if (
      (limits?.modelCalls ?? Infinity) - task.usage.contextCalls < 4 ||
      (limits?.modelTokens ?? Infinity) - (task.usage.budgetTokens ?? 0) < reserveForMain
    )
      return
    const binding = kernel.bind(this.id, AgentsModuleId)
    const read = async (scoped: AbortSignal) => {
      const executionId = 'peers:' + crypto.randomUUID()
      const result = await kernel.invoke(
        {
          mode: 'observe',
          id: executionId + ':1',
          sessionId: this.id,
          executionId,
          binding: kernel.bind(this.id, 'velaros:sessions'),
          operation: 'list',
          input: null,
        },
        scoped
      )
      return result.outcome === 'succeeded' ? result.value : undefined
    }
    const canList = () =>
      !workflowCustomization?.omitBranches?.includes('platform/sessions') &&
      this.dependencies.allowedModules().includes('velaros:sessions')
    const peers = canList() ? await reviewPeers(read, signal) : []
    const instructions = prompt(
      this.promptLanguage,
      peers.length ? 'maintenance.routing.peers' : 'maintenance.routing.split',
      ActRuntimeTuning.divisionScopeChars
    )
    const reusable = !!policy?.routeKey || typeof policy?.model !== 'function'
    const key = scriptOutputs.hash([
      text,
      instructions,
      binding,
      peers,
      model.id,
      policy?.routeKey ?? (typeof policy?.model !== 'function' ? policy?.model?.id : undefined),
    ])
    let picks = reusable ? readSelection(this.divisionCache, key) : undefined
    let requestId: Optional<string>
    const taskId = task.id
    this.routing.attempted = true
    this.routing.division = true
    if (!picks) {
      const start = performance.now()
      if (start < this.routingCache.resumeAt) return
      const result = await classifyRouting({
        text: JSON.stringify({
          task: text,
          peers: peers.length
            ? peers.map(({ title, summary, status }) => ({ title, summary, status }))
            : undefined,
        }),
        instructions,
        language: this.promptLanguage,
        role: 'division',
        cacheKey: peers.length ? 'task-peers-v1-' : 'task-division-v1-',
        resolve: routingModel,
        view: this.view,
        signal,
        start,
        timeoutMs,
        taskId,
        cache: this.routingCache,
        reserveForMain,
        outputTokens: ActRuntimeTuning.divisionOutputTokens,
        maxChars: ActRuntimeTuning.divisionAnswerChars,
        parse: (answer) => parseDivision(answer, text, peers.length),
        save: async (receipt) => {
          await this.context.append({
            kind: 'audit',
            title: 'routing:receipt',
            body: JSON.stringify({ taskId, receipt }),
          })
        },
      })
      if (!result) return
      picks = result.picks
      requestId = result.requestId
      if (reusable) rememberSelection(this.divisionCache, key, picks)
    }
    signal.throwIfAborted()
    if (
      !picks.length ||
      agents.pending(this.id) ||
      this.hasDecision() ||
      !this.dependencies.allowedModules().includes(AgentsModuleId)
    )
      return
    const current = await this.view.inspect()
    if (
      current?.id !== taskId ||
      current.goals.length !== 1 ||
      current.goals[0]?.id !== task.goals[0]?.id
    )
      return
    if (picks.length === 1) {
      const candidate = peers[Number(picks[0]) - 1]
      if (!candidate || !canList()) return
      const currentPeers = await reviewPeers(read, signal)
      signal.throwIfAborted()
      if (
        currentPeers.some(
          (peer) =>
            peer.id === candidate.id &&
            peer.startedAt === candidate.startedAt &&
            peer.title === candidate.title &&
            peer.status === candidate.status &&
            peer.summary === candidate.summary
        )
      )
        this.routing.peer = {
          to: candidate.id,
          title: candidate.title,
          summary: candidate.summary,
          status: candidate.status,
          requestId,
        }
      return
    }
    const [workerScope, mainScope] = picks
    // 通过正常 Kernel 入口重新鉴权。分类输出永远不能选择 profile、模块、写入声明或可执行程序。
    const executionId = 'division:' + crypto.randomUUID()
    const receipt = await kernel.invoke(
      {
        mode: 'execute',
        id: executionId + ':1',
        sessionId: this.id,
        executionId,
        binding,
        operation: 'start',
        input: {
          profile: 'worker',
          task: prompt(this.promptLanguage, 'maintenance.routing.assignment', workerScope!, text),
        },
      },
      signal
    )
    if (receipt.outcome !== 'succeeded') return
    const job = receipt.value as AgentJob
    await this.context.append({
      kind: 'audit',
      title: 'routing:assignment',
      body: JSON.stringify({
        taskId,
        requestId,
        executionId,
        assignment: { jobId: job.id, workerScope, mainScope },
      }),
    })
  }

  private async prepareFrame(signal: AbortSignal, maxChars: number, nativeTools: boolean) {
    const dynamicState = await this.programs.state()
    const observationScope = await this.observationScope(signal)
    const history = await this.observationHistory(signal)
    const currentDynamicState = await this.programs.state()
    if (
      observationScope !== (await this.observationScope(signal)) ||
      dynamicState.pendingDynamicOwner !== currentDynamicState.pendingDynamicOwner ||
      dynamicState.pendingObservationHistory?.selectionRef !==
        currentDynamicState.pendingObservationHistory?.selectionRef
    )
      throw new AppError('STALE_VIEW', '历史观察准备期间授权或选择已经变化')
    const exchangeRefs = dynamicState.pendingDynamicExchanges ?? []
    const exchanges: Array<NonNullable<ModelDynamicInput['exchanges']>[number]> = []
    for (const ref of exchangeRefs) {
      const record = await this.context.read(ref, { limit: 1 })
      const raw = await this.dependencies.storage.get(this.id, record.record.objectId)
      if (isNull(raw) || record.record.title !== 'model-tool-exchange')
        throw new AppError('NOT_FOUND', '动态原生往返记录缺失')
      const { delivery, ...exchange } = JSON.parse(raw)
      if (delivery !== 'dynamic') throw new AppError('PERMISSION', '原生往返不属于动态交付')
      const item: NonNullable<ModelDynamicInput['exchanges']>[number] = {
        exchange: modelRequestEncoder.toolExchange(exchange),
      }
      const responseRef = record.record.sources.find((source) => source.sessionId === this.id)
      if (responseRef) {
        const response = await this.context.read(responseRef, { limit: 1 })
        for (const source of response.record.sources) {
          const continuation = await this.context.read(source, { limit: 1 })
          if (continuation.record.title !== 'model-continuation') continue
          const body = await this.dependencies.storage.get(this.id, continuation.record.objectId)
          if (isNull(body)) throw new AppError('NOT_FOUND', '动态原生延续状态缺失')
          Object.assign(item, { continuation: modelRequestEncoder.continuation(JSON.parse(body)) })
        }
      }
      exchanges.push(item)
    }
    const stores = await this.dependencies.stores?.frame(
      Math.max(1, Math.min(8, Math.floor(maxChars / 4000))),
      Math.min(StoreProjectionLimits.activeChars, Math.floor(maxChars / 4))
    )
    signal.throwIfAborted()
    if (!this.dependencies.tool && this.goalSeed) await this.seedGoal(this.goalSeed, signal)
    const currentGoal = this.dependencies.tool
      ? null
      : await this.goal.frame(Math.min(GoalLimits.objectiveChars, Math.max(0, maxChars)), signal)
    const goal = currentGoal?.status === 'removed' ? null : currentGoal
    const goalControl =
      nativeTools && goal?.status === 'active'
        ? {
            module: 'velaros:system-goal',
            completion: prompt(this.promptLanguage, 'frame.goal.active'),
          }
        : undefined
    const environment = {
      ...frameEnvironment(this.dependencies.environment),
    }
    this.frameProjects = projectRoots(environment)
    this.frameBoundProjects = hasBoundProjects(environment)
    if (this.executionRunner.environment === 'node') {
      const node = this.dependencies.node
      const cwd = node?.scriptWorkspace ?? this.executionRunner.cwd
      const preloaded = cwd
        ? selectPreloadedScripts(await syncWorkspaceScripts(cwd, signal, node?.scripts, true))
        : []
      if (preloaded.length) environment.preloadedScripts = JSON.stringify(preloaded)
    }
    const cwd = this.executionRunner.cwd
    if (this.executionRunner.environment === 'node' && !isUndefined(cwd)) environment.cwd = cwd
    if (this.dependencies.parentTask) environment.parentTask = this.dependencies.parentTask
    let environmentVersion: string | undefined
    // 同一工作帧的调度和正文使用同一次读取。工作流只接收是否需要主上下文，不接收私有内容。
    const plan = this.dependencies.tool ? undefined : (await this.view.inspect())?.plan
    const pendingRecall = !this.conventionTopics.length
    const recalledMemory = await this.readConventions(signal)
    const requiresMain =
      recalledMemory?.length ||
      plan?.steps.some((step) => step.status !== 'done') ||
      (goal && ['active', 'paused', 'blocked'].includes(goal.status))
    const inventory = await this.inventory(
      signal,
      (value) => {
        environmentVersion = value
      },
      requiresMain ? true : undefined,
      activeProtocolGuidance(this.config, this.promptLanguage, {
        native: nativeTools,
        plan: Boolean(plan && isUndefined(this.dependencies.workflowCustomization?.stages?.orient)),
        jobs: !!dynamicState.jobs?.some(
          ({ status }) => status === 'queued' || status === 'running' || status === 'unknown'
        ),
        observation: Boolean(dynamicState.observation && observationScope),
        history: Boolean(history),
      })
    )
    return {
      stores,
      goal,
      goalControl,
      environment,
      inventory,
      plan,
      seenOperations: new Map(this.seenOperations),
      receipts: dynamicState.receipts,
      previousVisible: dynamicState.previousVisible,
      environmentVersion,
      decisions: this.decisionFrame(),
      // 开场选择在 inventory 的宿主工作流里完成。按原版本复核后才交给主模型。
      recalledMemory:
        pendingRecall && this.conventionTopics.length
          ? await this.readConventions(signal)
          : recalledMemory,
      observationHistory: history,
      observationScope,
      observationLease: dynamicState.observationLease,
      observationHistoryHead: dynamicState.observationHistoryHead,
      pendingDynamicOwner: dynamicState.pendingDynamicOwner,
      selectionRef: dynamicState.pendingObservationHistory?.selectionRef,
      exchangeRefs,
      exchanges,
    }
  }

  private async beginFrame(
    view: ModelView,
    signal: AbortSignal,
    maxChars: number,
    nativeTools: boolean
  ) {
    const capabilities = () => {
      try {
        return scriptOutputs.hash([
          this.dependencies
            .allowedModules()
            .map((module) => this.dependencies.kernel.describe(module)),
          this.dependencies.environment,
        ])
      } catch (error) {
        if ((error as { code?: string }).code === 'NOT_FOUND')
          throw new AppError('STALE_VIEW', '能力授权已变化，需重新准备帧')
        throw error
      }
    }
    const version = capabilities()
    const stable = await this.prepareFrame(signal, maxChars, nativeTools)
    if (version !== capabilities())
      throw new AppError('STALE_VIEW', '稳定材料准备期间能力授权发生变化')
    const memory = await this.memory.beginFrame(
      view,
      this.observationResult,
      this.observationImages,
      signal,
      maxChars
    )
    const dynamicDeliveries = new Set<string>()
    return {
      retainFrames: true,
      project: (budget: number, maxImages?: number) =>
        this.project(budget, stable, memory, signal, version, maxImages),
      reconcile: async (...args: Parameters<typeof memory.reconcile>) => {
        const result = await memory.reconcile(...args)
        if (result.dynamic) dynamicDeliveries.add(result.body)
        return result
      },
      publish: async (body: string, currentSignal: AbortSignal) => {
        currentSignal.throwIfAborted()
        const node = this.dependencies.node
        // 环境索引读取失败时保留帧内诊断；没有取得版本基线就不做发布前版本比较。
        if (node && !isUndefined(stable.environmentVersion)) {
          let lease: NodeRuntimeLease | undefined
          try {
            lease = await node.acquireRuntime?.(currentSignal)
            currentSignal.throwIfAborted()
            if (
              stable.environmentVersion !==
              scriptOutputs.hash(toNullable(lease?.environment ?? node.runtime))
            )
              throw new AppError('STALE_VIEW', '发布前 npm 环境版本发生变化')
          } finally {
            await lease?.release()
          }
        }
        if (version !== capabilities())
          throw new AppError('STALE_VIEW', '发布前能力授权或环境事实发生变化')
        if (!(await this.view.validate(view, currentSignal)))
          throw new AppError('STALE_VIEW', '发布前证据版本发生变化')
        if (
          stable.observationScope !== (await this.observationScope(currentSignal)) ||
          stable.pendingDynamicOwner !== (await this.programs.state()).pendingDynamicOwner
        )
          throw new AppError('STALE_VIEW', '发布前历史观察授权已经变化')
        const ref = await memory.publish(body, currentSignal)
        if (dynamicDeliveries.has(body) && (stable.selectionRef || stable.exchangeRefs.length))
          await this.programs.registerDynamicDelivery(
            JSON.parse(body).frameId,
            stable.selectionRef,
            stable.exchangeRefs,
            currentSignal
          )
        return ref
      },
    }
  }

  private async project(
    maxChars: number,
    stable: Awaited<ReturnType<RuntimeSession['prepareFrame']>>,
    memory: Awaited<ReturnType<ContextMemoryApi['beginFrame']>>,
    signal: AbortSignal,
    version: string,
    maxImages?: number
  ) {
    const { stores, goal, goalControl, environment } = stable
    const tool = this.dependencies.tool?.material?.(
      Math.min(ActRuntimeTuning.modelToolContextChars, Math.floor(maxChars / 2))
    )
    const inventoryBudget = Math.min(ActRuntimeTuning.inventoryChars, Math.floor(maxChars / 4))
    const inventory = presentInventory(
      boundedInventory(stable.inventory, inventoryBudget, this.routingInput)
    )
    const observedAt = Date.now()
    const deadline = this.executionDeadline()
    const executionTime = {
      observedAt,
      deadline: toNullable(deadline),
      remainingMs: isUndefined(deadline) ? null : Math.max(0, deadline - observedAt),
      runWindowDeadline: toNullable(this.runDeadline),
      runWindowRenewable: Boolean(this.dependencies.renewRuns),
    }
    const extra =
      JSON.stringify(executionTime).length +
      JSON.stringify(environment).length +
      JSON.stringify(inventory).length +
      (stable.recalledMemory ? JSON.stringify(stable.recalledMemory).length : 0) +
      (stable.plan ? JSON.stringify(stable.plan).length : 0) +
      (goal ? JSON.stringify(goal).length : 0) +
      (goalControl ? JSON.stringify(goalControl).length : 0) +
      (stores ? JSON.stringify(stores).length : 0) +
      (tool ? JSON.stringify(tool).length : 0)
    const projected = await memory.project(Math.max(1, maxChars - extra), maxImages)
    const frame = JSON.parse(projected.body)
    if (
      !stable.observationScope ||
      stable.observationHistoryHead?.scopeFingerprint !== stable.observationScope
    )
      delete frame.partitions.observation.snapshotId
    if (stable.recalledMemory) frame.partitions.runtime.recalledMemory = stable.recalledMemory
    if (stable.decisions) frame.partitions.runtime.decisions = stable.decisions
    if (isFalse(this.config.observationPrograms))
      frame.partitions.observation.availability = {
        available: false,
        reason: this.config.observationUnavailableReason,
      }
    if (stable.observationHistory && stable.selectionRef)
      frame.partitions.observation.history = {
        selectionRef: stable.selectionRef,
        result: stable.observationHistory,
      }
    if (!isEmpty(stable.exchangeRefs))
      frame.partitions.observation.dynamicExchangeRefs = stable.exchangeRefs
    if (!isEmpty(stable.exchanges)) frame.partitions.observation.dynamicExchanges = stable.exchanges
    if (this.executionRunner.environment === 'node') frame.presentation = 'node'
    frame.partitions.runtime = {
      ...frame.partitions.runtime,
      environment,
      inventory,
      executionTime,
    }
    // 同一任务里此前运行的输入只作上文，模型据此只回应本次运行的新请求
    frame.partitions.task.goals = frame.partitions.task.goals.map(
      (goal: { record: { ref: { id: string } } }) =>
        this.runInputs.has(goal.record.ref.id) ? goal : { ...goal, earlier: true }
    )
    if (stable.plan) frame.partitions.task.plan = stable.plan
    if (!this.dependencies.tool) {
      const runtime = frame.partitions.runtime
      const work = projectWork(
        stable.plan,
        runtime.taskId,
        runtime.jobs,
        runtime.children,
        stable.receipts,
        stable.previousVisible
      )
      if (work) runtime.work = work
      // 交接、引导和工作树切换后，按实际就绪节点重新排当帧资源，沿用同一份授权目录。
      const active = activeText(stable.plan, work, frame.partitions.task.goals)
      if (active && active.text !== this.routingInput && stable.inventory.totals.liveBranches) {
        runtime.inventory = presentInventory(
          boundedInventory(stable.inventory, inventoryBudget, active.text)
        )
      }
      if (
        this.dependencies.workflowCustomization?.mode !== 'replace' &&
        this.dependencies.audience !== 'worker' &&
        this.contextPhase === 'work' &&
        (!stable.plan || stable.plan.taskId === runtime.taskId)
      ) {
        const budget = Math.min(Math.floor(maxChars / 12), maxChars - projected.body.length - extra)
        const goals = frame.partitions.task.goals
        const choose = (advice?: ToolAdvice) =>
          toolRoutes(
            stable.inventory,
            stable.plan,
            work,
            goals,
            stable.seenOperations,
            (id) => this.dependencies.kernel.describe(id),
            budget,
            advice?.operations ??
              (this.routing.peer ? [{ module: 'velaros:sessions', operation: 'ask' }] : undefined),
            !this.routing.division &&
              !runtime.children?.length &&
              isUndefined(this.dependencies.workflowCustomization?.stages?.execute),
            this.routing.peer
          )
        runtime.toolRoutes = choose()
        const resolve = this.dependencies.routingModel
        const policy = this.dependencies.contextOptions?.maintenance
        const model = this.dependencies.model
        if (
          resolve &&
          model &&
          policy !== false &&
          policy?.routing !== false &&
          (!this.routing.attempted || this.routing.advice)
        ) {
          const remaining =
            Math.min(deadline ?? Infinity, this.runDeadline ?? Infinity) - Date.now()
          const timeoutMs = Math.min(
            policy?.routing?.timeoutMs ?? ActRuntimeTuning.routingTimeoutMs,
            ActRuntimeTuning.routingTimeoutMs
          )
          const catalog =
            !runtime.toolRoutes &&
            (this.routing.advice ? budget > 0 : budget >= ActRuntimeTuning.routeBytes) &&
            !work?.focus &&
            active &&
            (active.step || active.text === this.routingInput) &&
            (this.routing.advice ||
              (!stable.seenOperations.size && (active.step || !runtime.jobs?.length))) &&
            routingCatalog(stable.inventory, active.text)
          if (
            catalog &&
            active &&
            (this.routing.advice || remaining > timeoutMs + ActRuntimeTuning.routingReserveMs)
          ) {
            const advice = await adviseTools({
              resolve,
              run: this.routing,
              cache: this.routingCache,
              view: this.view,
              signal,
              catalog,
              text: active.text,
              step: active.step,
              taskId: runtime.taskId,
              language: this.promptLanguage,
              timeoutMs,
              profileScope: scriptOutputs.hash([
                model.id,
                // 完整帧含临时环境身份。跨重开只复用同一业务授权和操作集合的收益样本。
                [...new Set(catalog.map((c) => c.module))]
                  .sort()
                  .map((id) => [
                    this.dependencies.kernel.describe(id).binding,
                    Object.keys(
                      stable.inventory.capabilities.find((c) => !c.member && c.module === id)!
                        .operations
                    ).sort(),
                  ]),
                typeof policy?.model === 'function' ? undefined : policy?.model?.id,
              ]),
              adaptive: policy?.routing?.adaptive !== false,
              history: (title) => routingHistory(this.dependencies.storage, this.id, title),
              scope: scriptOutputs.hash([
                version,
                stable.inventory.branches,
                stable.plan,
                model.id,
              ]),
              routeKey:
                policy?.routeKey ??
                (typeof policy?.model === 'function' ? undefined : policy?.model?.id),
              reusable: !!policy?.routeKey || typeof policy?.model !== 'function',
              reserveForMain: model.limits.inputTokens + model.limits.outputTokens,
              save: async (receipt) => {
                await this.context.append({
                  kind: 'audit',
                  title: 'routing:receipt',
                  body: JSON.stringify({ taskId: runtime.taskId, receipt }),
                })
              },
            })
            signal.throwIfAborted()
            if (advice?.operations.length) runtime.toolRoutes = choose(advice)
          }
        }
      }
    }
    if (goal) frame.partitions.runtime.goal = goal
    if (goalControl) frame.partitions.runtime.goalControl = goalControl
    if (stores) frame.partitions.runtime.stores = stores
    if (tool) frame.partitions.runtime.modelTool = tool
    frame.memoryStatus.footprint.runtime = JSON.stringify(frame.partitions.runtime).length
    const body = JSON.stringify(frame)
    const observation = frame.partitions.observation
    const observed = Boolean(
      observation.sourceRef ||
        observation.resultRef ||
        observation.text ||
        stable.exchangeRefs.length
    )
    const appendState = {
      scope: scriptOutputs.hash([
        this.id,
        environment.cwd,
        environment.projects,
        environment.workspace,
        projected.authorizationReset,
        // 仅在相同授权和记忆版本下沿用包含动态约定的请求。撤销后不从旧前缀恢复正文。
        stable.recalledMemory?.map(({ id, revision }) => [id, revision]),
      ]),
      observationScope:
        stable.observationScope && observation.sourceRef && stable.observationLease
          ? scriptOutputs.hash([
              stable.observationScope,
              stable.observationLease.id,
              observation.sourceRef,
            ])
          : undefined,
      observed,
      transient: Boolean(
        stable.selectionRef ||
          observation.history ||
          stable.exchangeRefs.length ||
          (observed && !observation.snapshotId)
      ),
    }

    return {
      ...projected,
      body,
      appendState,
      dynamic: memoryFrameTail(body, this.promptLanguage).dynamic,
    }
  }

  private hasDecision(): boolean {
    return [...this.decisions.values()].some((event) => event.handoff)
  }

  /** 组帧冻结同一份数据，终止交接优先。未装入本帧的事件继续待交付。 */
  private decisionFrame() {
    const entries = [...this.decisions].sort((a, b) => Number(b[1].handoff) - Number(a[1].handoff))
    const frame = []
    let left = ObservationLimits.maxChars
    for (const [executionId, event] of entries) {
      const item = { executionId, ...event }
      left -= JSON.stringify(item).length + 1
      if (left < 0) break // 留给下一帧
      frame.push(item)
    }
    return frame.length ? frame : undefined
  }

  private async waitDecision(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.hasDecision()) return
    let notify!: () => void
    try {
      await new Promise<void>((resolve) => {
        notify = resolve
        this.decisionWaiters.add(notify)
        signal.addEventListener('abort', notify, { once: true })
      })
    } finally {
      this.decisionWaiters.delete(notify)
      signal.removeEventListener('abort', notify)
    }
  }

  /** 主动执行和纯文本等待共用事件订阅。先安装监听，再让出当前调用栈。 */
  private async waitExecution(
    signal: AbortSignal,
    options?: {
      accept: (id: string, resultRef?: string) => boolean
      foreground: boolean
      steering?: AbortSignal
    }
  ): Promise<void> {
    const controller = new AbortController()
    const combined = AbortSignal.any([
      signal,
      controller.signal,
      ...(options?.steering ? [options.steering] : []),
    ])
    try {
      combined.throwIfAborted()
      const progress: Array<Promise<unknown>> = []
      this.registry.assertHealthy()
      if (this.registry.busy()) progress.push(this.registry.waitProgress(combined, options?.accept))
      const agents = this.dependencies.agents
      if (agents && (options || agents.pending(this.id))) {
        const child = agents.waitAny(this.id, combined, !!options)
        // 仅在前台执行已收到子任务事件时，合并同源的 agents.wait 回执。
        progress.push(
          options?.foreground
            ? child.then(() =>
                TimerScope.sleep(ActRuntimeTuning.childReceiptGraceMs, { signal: combined })
              )
            : child
        )
      }
      if (isEmpty(progress)) return
      progress.push(this.waitDecision(combined))
      if (this.dependencies.stores && !options?.foreground)
        progress.push(this.dependencies.stores.wait(combined))
      await Promise.race(progress)
    } catch (error) {
      if (!options?.steering?.aborted || error !== combined.reason) throw error
    } finally {
      controller.abort()
    }
    signal.throwIfAborted()
    this.registry.assertHealthy()
  }

  public async *submit(
    input: string | ActInput,
    signal?: AbortSignal,
    options: RuntimeSubmitOptions = {}
  ): AsyncIterable<ActRunEvent> {
    if (this.closed || this.registry.activeNow() || this.controls.size)
      throw new AppError('CLOSED', '会话已关闭或已有活动程序')
    if (!this.agent) throw new AppError('UNAVAILABLE', '运行时尚未配置模型驱动')
    if (this.modelRunning) throw new AppError('CONFLICT', '会话已有活动模型运行')
    if (!isUndefined(options.deadline)) {
      if (!Number.isSafeInteger(options.deadline) || options.deadline <= 0)
        throw new AppError('VALIDATION', '提交期限必须是正安全整数 Unix 毫秒时间戳')
      if (options.deadline <= Date.now()) throw createTimeoutError('宿主提交期限已到')
    }
    if (!isString(input) && input.task === 'new' && this.dependencies.agents?.pending(this.id))
      throw new AppError('CONFLICT', '子任务仍在运行，不能切换逻辑任务')
    const controller = new AbortController()
    const combined = AbortSignal.any([
      controller.signal,
      this.lifetime.signal,
      ...(signal ? [signal] : []),
    ])
    const timers = new TimerScope({ name: 'RuntimeSession.submit' })
    this.decisions.clear()
    this.modelRunning = true
    this.submissionDeadline = options.deadline
    this.runController = controller
    try {
      const expire = () => {
        if (controller.signal.aborted || isUndefined(this.submissionDeadline)) return
        const remaining = this.submissionDeadline - Date.now()
        if (remaining <= 0) controller.abort(createTimeoutError('宿主提交期限已到'))
        else
          timers.after(Math.min(remaining, 2_147_483_647), expire, {
            signal: controller.signal,
            unref: true,
          })
      }
      expire()
      combined.throwIfAborted()
      await this.registry.trackHostOperation(this.recoverInterrupted(combined))
      combined.throwIfAborted()
      if (this.dependencies.automatic)
        await this.registry.trackHostOperation(this.dependencies.automatic.restoreTiming(combined))
      combined.throwIfAborted()
      this.runDeadline = Date.now() + this.dependencies.limits.timeoutMs
      this.runInputs.clear()
      this.seenOperations.clear()
      this.routing = { attempted: false }
      this.routingInput = typeof input === 'string' ? input : input.text
      this.reviewInput =
        !options.goal &&
        (typeof input === 'string' ||
          (!input.origin && !input.files?.length && !input.images?.length))
          ? this.routingInput
          : undefined
      this.explicitMemory = false
      this.conventionTopics = this.recallTopics(
        typeof input === 'string' || !input.origin ? (this.routingInput ?? '') : ''
      )
      this.goalSeed = options.goal?.trim() || undefined
      let completed = false
      try {
        for await (const event of this.agent.submit(input, combined)) {
          const observation = this.routing.observation
          if (event.type === 'state') completed = event.status === 'completed'
          if (event.type === 'usage' && observation && observation.firstWorkTokens === undefined)
            observation.firstWorkTokens =
              event.cacheReadTokens === undefined
                ? null
                : event.inputTokens - event.cacheReadTokens + event.outputTokens
          if (event.type === 'input') {
            this.runInputs.add(event.ref.id)
            if (event.source === 'steer') this.routing.peer = undefined
            if (event.source === 'steer' && observation) {
              observation.redirected = true
              this.routing.advice = undefined
            }
          }
          yield event
        }
        // Agent 已完整交付失败事件并完成真实收尾；基础故障仍向宿主传播原对象。
        this.registry.assertHealthy()
      } finally {
        const obs = this.routing.observation
        if (obs) {
          try {
            const feedback = evaluateRouting(
              obs,
              completed && !combined.aborted && !this.registry.failed,
              Date.now()
            )
            await this.context.append({
              kind: 'audit',
              title: obs.title,
              body: JSON.stringify(feedback),
            })
          } catch (error) {
            Log.tag('ActRuntime').debug('未保存选路评估，保留本次任务结果', error)
          }
        }
        controller.abort()
        await this.dependencies.automatic?.stop()
        await this.dependencies.agents?.cancelParent(this.id)
      }
    } finally {
      timers.dispose()
      controller.abort()
      this.modelRunning = false
      this.decisions.clear()
      this.frameProjects = undefined
      this.runDeadline = undefined
      this.submissionDeadline = undefined
      this.runController = undefined
      this.goalSeed = undefined
      this.routingInput = undefined
      this.reviewInput = undefined
      this.routing = { attempted: true }
    }
  }

  public async getGoal() {
    this.lifetime.signal.throwIfAborted()
    return this.registry.trackHostOperation(this.goal.get(this.lifetime.signal))
  }
  public async updateGoal(input: GoalUpdate) {
    this.lifetime.signal.throwIfAborted()
    return this.registry.trackHostOperation(this.goal.update(input, this.lifetime.signal))
  }
  public async controlGoal(input: GoalControl) {
    this.lifetime.signal.throwIfAborted()
    return this.registry.trackHostOperation(this.goal.control(input, this.lifetime.signal))
  }

  public async listNotes(input: { after?: string; limit?: number } = {}) {
    this.lifetime.signal.throwIfAborted()
    return this.registry.trackHostOperation(this.memory.list(input, this.lifetime.signal))
  }
  public async readNote(input: RuntimeNoteRead) {
    this.lifetime.signal.throwIfAborted()
    return this.registry.trackHostOperation(this.memory.readNote(input, this.lifetime.signal))
  }
  public async setNoteResident(input: RuntimeNoteRetention) {
    this.lifetime.signal.throwIfAborted()
    return this.registry.trackHostOperation(
      this.memory.update(
        { key: input.key, baseRevision: input.baseRevision, resident: input.resident },
        this.lifetime.signal
      )
    )
  }

  public async steer(input: string | ActInput) {
    if (!this.agent) throw new AppError('UNAVAILABLE', '会话没有模型运行服务')
    this.dependencies.automatic?.cancel()
    this.conventionTopics = []
    return this.agent.steer(input)
  }
  public async answer(answer: ActAnswer) {
    if (!this.agent) throw new AppError('UNAVAILABLE', '会话没有模型运行服务')
    this.dependencies.automatic?.cancel()
    this.conventionTopics = []
    return this.agent.answer(answer)
  }
  public async inspect() {
    if (!this.agent) throw new AppError('UNAVAILABLE', '会话没有模型运行服务')
    const agent = this.agent
    return this.dependencies.readHistory(() => agent.inspect())
  }

  /** 读取真实任务身份和最新计划，工作树仅与同版本计划组合。 */
  public async workCheckpoint(): Promise<BriefCheckpoint> {
    const task = await this.view.inspect()
    const work = this.acceptedWork
    const matching =
      work &&
      work.taskId === task?.id &&
      work.planKey === (task.plan ? scriptOutputs.hash(task.plan) : undefined)
        ? work
        : undefined
    return {
      taskId: task?.id,
      plan: task?.plan,
      blocked: matching?.blocked,
      ready: matching?.ready,
      collaboration: matching?.collaboration,
    }
  }

  public getPlan(): Promise<Nullable<TaskPlan>> {
    return this.dependencies.readHistory(async () => toNullable((await this.view.inspect())?.plan))
  }
  public async waitForChanges(signal: AbortSignal): Promise<void> {
    if (this.closed || !this.dependencies.stores)
      throw new AppError('CLOSED', '会话已关闭或没有获配 store')
    return this.dependencies.stores.wait(AbortSignal.any([signal, this.lifetime.signal]))
  }
  public async events(after?: number, limit?: number) {
    if (!this.agent) throw new AppError('UNAVAILABLE', '会话没有模型运行服务')
    const agent = this.agent
    return this.dependencies.readHistory(() => agent.events(after, limit))
  }
  public async trace(turnId: string, maxChars?: number) {
    return this.dependencies.readHistory(() =>
      new RuntimeTrace(this.id, this.dependencies.storage, this.dependencies.journal).read(
        turnId,
        maxChars
      )
    )
  }
  public cancel() {
    this.runController?.abort()
    this.agent?.cancel()
    this.controlController?.abort()
  }
  public async request(
    kind: ActInteraction['kind'],
    message: string,
    signal: AbortSignal,
    detail?: unknown
  ) {
    if (!this.agent) throw new AppError('UNAVAILABLE', '会话没有模型运行服务')
    return this.agent.request(kind, message, signal, detail)
  }

  public async script(
    input: ScriptSubmission,
    signal: AbortSignal = new AbortController().signal,
    options?: ScriptControlOptions
  ): Promise<ScriptSubmissionReceipt> {
    if (this.closed || this.modelRunning) throw new AppError('CLOSED', '会话已关闭或正在运行模型')
    return this.control(
      input,
      signal,
      options,
      toNullable((await this.programs.state()).observation)
    )
  }

  public async observe(
    program: ScriptObservationProgram,
    signal?: AbortSignal,
    options?: ScriptControlOptions
  ): Promise<ObservationRegistration | ObservationHistorySelectionReceipt> {
    const result = await this.script({ observe: program }, signal, options)
    if (result.status === 'rejected') {
      const { code, message, ...fields } = result.observe ?? {}
      throw AppError.withFields(code ?? 'VALIDATION', message ?? '', fields)
    }
    return result.observe as ObservationRegistration | ObservationHistorySelectionReceipt
  }

  public async execute(
    program: ScriptSourceProgram | ScriptReferenceProgram,
    turns: ScriptRetention = ScriptLeaseLimits.defaultTurns,
    signal?: AbortSignal,
    options?: ScriptControlOptions
  ): Promise<ScriptExecutionReceipt> {
    const result = await this.script(
      { execute: { ...program, retainTurns: turns } },
      signal,
      options
    )
    if (result.status === 'rejected') {
      const { code, message, ...fields } = (result.execute as ScriptControlReceipt) ?? {}
      throw AppError.withFields(code ?? 'VALIDATION', message ?? '', fields)
    }
    return result.execute as ScriptExecutionReceipt
  }

  private async control(
    input: unknown,
    signal: AbortSignal,
    options: Optional<ScriptControlOptions>,
    expectedObservation: Nullable<string>
  ): Promise<ScriptSubmissionReceipt> {
    signal.throwIfAborted()
    const request = standardModules.parseScript(input)
    if (options && (!options.callId || options.callId.length > 2048))
      throw new AppError('VALIDATION', '调用身份长度无效')
    const control = scriptControlIdentity(
      this.id,
      options?.callId ?? crypto.randomUUID(),
      'script',
      request,
      expectedObservation
    )
    const running = this.controls.get(control.id)
    if (running) {
      if (running.fingerprint !== control.fingerprint)
        throw new AppError('SCRIPT_CALL_CONFLICT', '同一调用身份不能用于另一份输入')
      return running.pending
    }
    if (this.closed || this.modelRunning || this.registry.activeNow() || this.controls.size)
      throw new AppError('SCRIPT_BUSY', '会话已关闭或已有活动运行')
    const controller = new AbortController()
    const cancel = (): void => controller.abort(signal.reason)
    this.controlController = controller
    signal.addEventListener('abort', cancel, { once: true })
    const pending = this.dispatchSubmission(request, control, controller.signal)
    this.controls.set(control.id, { fingerprint: control.fingerprint, pending })
    try {
      return await pending
    } finally {
      this.controls.delete(control.id)
      this.controlController = undefined
      signal.removeEventListener('abort', cancel)
    }
  }

  private async dispatchSubmission(
    request: ScriptSubmission,
    control: ScriptControlIdentity,
    signal: AbortSignal
  ): Promise<ScriptSubmissionReceipt> {
    const historyOwner =
      request.observe && 'history' in request.observe
        ? await this.programs.observationDeliveryOwner(signal)
        : undefined
    await this.recoverInterrupted(signal)
    signal.throwIfAborted()
    const saved = await this.programs.receipt(control)
    if (saved) return recoverScriptSubmission(saved, control)
    const observe = request.observe
      ? await this.prepareProgram(request.observe, control, signal, false, historyOwner)
      : undefined
    const {
      retainTurns = ScriptLeaseLimits.defaultTurns,
      timeoutMs,
      ...program
    } = request.execute ?? {}
    const execute = request.execute
      ? await this.prepareProgram(
          program as CodeProgramRequest | ScriptReferenceProgram,
          control,
          signal,
          true
        )
      : undefined
    const prepared = [observe, execute].filter((item): item is PreparedScript => Boolean(item))
    const rejected = prepared.filter((item) => item.receipt.status === 'rejected')
    if (!isEmpty(rejected))
      return recoverScriptSubmission(
        (
          await this.programs.publish(
            rejected,
            control,
            {
              status: 'rejected',
              executed: false,
              observe: observe?.receipt.status === 'rejected' ? observe.receipt : undefined,
              execute: execute?.receipt.status === 'rejected' ? execute.receipt : undefined,
            },
            false,
            true,
            signal
          )
        ).receipt,
        control
      )
    const existingLease = (await this.view.inspect())?.lease
    if (execute) await this.ensureView(signal)
    try {
      const receipt: ScriptSubmissionReceipt = {
        status: execute ? 'prepared' : 'completed',
        executed: false,
        observe: observe ? observe.receipt : undefined,
        execute: execute ? execute.receipt : undefined,
      }
      let published
      try {
        published = await this.programs.publish(
          prepared,
          control,
          receipt,
          Boolean(observe),
          false,
          signal
        )
      } catch (error) {
        signal.throwIfAborted()
        const failure = error as {
          code?: string
          message?: string
          currentRef?: LooseOptional<string>
        }
        if (!observe || !['SCRIPT_CONFLICT', 'SCRIPT_BUSY'].includes(failure.code ?? ''))
          throw error
        const ref = failure.currentRef ?? (await this.programs.state()).observation
        const rejected: ScriptControlReceipt = {
          status: 'rejected',
          executed: false,
          code: failure.code,
          message: failure.message,
          currentRef: ref,
          sourceRef: toOptional(ref),
        }
        return recoverScriptSubmission(
          (
            await this.programs.publish(
              [],
              control,
              { status: 'rejected', executed: false, observe: rejected },
              false,
              true,
              signal
            )
          ).receipt,
          control
        )
      }
      if (!published.claimed) return recoverScriptSubmission(published.receipt, control)
      if (!execute) return published.receipt
      const outcome = (await this.launch(
        { sourceRef: execute.receipt.sourceRef! },
        signal,
        'execute',
        retainTurns,
        control.id,
        execute.receipt.parentRef,
        undefined,
        timeoutMs
      )) as ScriptExecutionReceipt
      const completed = await this.programs.finish(control, {
        ...receipt,
        status: 'completed',
        executed: true,
        execute: outcome,
      })
      await this.view.build({
        maxChars: this.dependencies.limits.projectionChars,
        visibleExecutionIds: (await this.programs.state()).leases.map((item) => item.executionId),
      })
      return completed
    } finally {
      if (execute && !existingLease) await this.view.end()
    }
  }

  private async ensureView(signal?: AbortSignal): Promise<void> {
    if (this.view && !(await this.view.inspect())?.lease) {
      const goal = (await this.context.inspect()).protected[0]
      if (!goal) throw new AppError('VALIDATION', '先登记用户目标')
      await this.view.begin(goal, signal)
    }
  }

  private async prepareProgram(
    requested:
      | CodeProgramRequest
      | ScriptReferenceProgram
      | ScriptObservationEdit
      | ScriptObservationProgram,
    control: ScriptControlIdentity,
    signal: AbortSignal,
    execute: boolean,
    historyOwner?: string,
    modelExecution?: 'single' | 'batch',
    sourceAssertion?: string
  ): Promise<PreparedScript> {
    if ('history' in requested) {
      if (execute) throw new AppError('VALIDATION', '观察历史只能通过 observe 选择')
      if (!historyOwner) throw new AppError('STALE_VIEW', '观察历史选择缺少接受时的任务归属')
      return {
        history: observationHistoryRequest(requested.history),
        historyOwner,
        receipt: {
          status: 'selected',
          selectionRef: (await createContextReference(this.dependencies.storage, this.id)).id,
          effective: 'next-model-turn',
          executed: false,
        },
      }
    }
    if (!execute && isFalse(this.config.observationPrograms))
      throw new AppError(
        'UNAVAILABLE',
        this.config.observationUnavailableReason ?? '宿主不支持只读观察程序'
      )
    const { refresh, ...requestedProgram } = requested as Exclude<
      ScriptObservationProgram,
      { readonly history: unknown }
    >
    let program = requestedProgram
    const active = toNullable((await this.programs.state()).observation)
    let parentRef =
      'sourceRef' in program
        ? program.sourceRef
        : execute
          ? undefined
          : toOptional(control.expectedObservation)
    let candidate: Optional<CodeProgramRequest>
    let version: Optional<ScriptProgramVersion>
    let snapshot: ScriptProgramVersion['snapshot']
    try {
      if ('snapshot' in program) {
        if (execute) throw new AppError('VALIDATION', '纯快照只能登记到 observe')
        const requestedSnapshot = program.snapshot
        const provider = this.dependencies.contextOptions?.snapshots?.find(
          (item) => item.id === requestedSnapshot.provider
        )
        if (!provider || !this.dependencies.allowedModules().includes(provider.moduleId))
          throw new AppError('PERMISSION', '当前会话没有该纯快照提供者')
        this.dependencies.kernel.bind(this.id, provider.moduleId)
        snapshot = {
          provider: provider.id,
          plan: requestedSnapshot.plan,
          input: provider.prepare(requestedSnapshot.plan, requestedSnapshot.input),
          revision: provider.revision,
        }
        program = { source: provider.source, input: { plan: snapshot.input } }
      }
      if (!('source' in program) && !('sourceRef' in program)) {
        if (execute || !control.expectedObservation)
          throw new AppError('SCRIPT_REF', '当前没有可增量编辑的观察版本，请先提供 source')
        program = { ...program, sourceRef: control.expectedObservation }
      }
      candidate = await this.resolveProgram(program, signal)
      if (!execute) {
        if (active !== control.expectedObservation)
          throw AppError.withFields('SCRIPT_CONFLICT', '模型看到的观察版本已经变化', {
            currentRef: active,
          })
        if ('sourceRef' in program) {
          const base = await this.programs.version(program.sourceRef)
          if (
            base?.snapshot &&
            !program.edits &&
            !Object.hasOwn(program, 'input') &&
            !Object.hasOwn(program, 'blobs')
          )
            snapshot = base.snapshot
          const expected = base?.kind === 'draft' ? base.baseObservation : program.sourceRef
          if ((program.edits || base?.kind === 'draft') && expected !== active)
            throw AppError.withFields('SCRIPT_CONFLICT', '编辑底稿已不是当前观察版本', {
              currentRef: active,
            })
        }
      }
      const allowedModules = this.dependencies.allowedModules()
      const script = createKernelScriptSession({
        packages: this.dependencies.packages(allowedModules),
        allowedModules,
        runtime: this.dependencies.kernel,
        runner: execute ? this.executionRunner : this.dependencies.runner,
        sessionId: this.id,
        executionId: control.id,
        mode: execute ? 'execute' : 'observe',
      })
      if ('sourceRef' in program && program.edits) {
        const edited = script.edit(candidate, program.edits)
        if (!edited.ok) {
          const { code, message, ...fields } = edited
          throw AppError.withFields(code, message, fields)
        }
        candidate = edited.program
      }
      if (
        !isUndefined(sourceAssertion) &&
        sourceAssertion !== candidate.source &&
        ((candidate.language ?? 'node') !== 'node' ||
          sourceAssertion.trimEnd() !== candidate.source.trimEnd())
      )
        throw new AppError(
          'SCRIPT_CONFLICT',
          '附带的完整代码与引用解析后的源码不同，本批未执行。请只提交完整 code（移除 sourceRef、edits），或保留引用和 edits、将 code 留空。'
        )
      let check = script.check(candidate)
      let original: PreparedScript['original']
      let preflight: ScriptControlReceipt['preflight']
      let suggestedEdits: ScriptControlReceipt['suggestedEdits']
      if (modelExecution) {
        const retryOf =
          'sourceRef' in program &&
          program.edits &&
          (await this.programs.version(program.sourceRef))?.kind === 'draft'
            ? program.sourceRef
            : undefined
        const syntaxError =
          !check.ok &&
          check.diagnostics.some(
            (d) => (d.code >= 1000 && d.code < 2000) || (d.code >= 8000 && d.code < 8100)
          )
        preflight = { syntaxError, retryOf }
        if ((candidate.language ?? 'node') === 'node' && check.ok) {
          const issue = checkModelProgram(
            check.transpiled === undefined ? candidate : { ...candidate, source: check.transpiled }
          )
          if (issue) check = { ok: false, diagnostics: [issue] }
        } else if (!check.ok && syntaxError && !check.omitted && 'source' in program) {
          const repair = proposeRepair(candidate, check.diagnostics, script)
          // 即使修正的是纯输出，也不能由此放行同批的其他写入或观察注册。
          if (modelExecution === 'single' && repair?.automatic) {
            const originalRef = (await createContextReference(this.dependencies.storage, this.id))
              .id
            original = {
              program: candidate,
              version: {
                sourceRef: originalRef,
                baseObservation: control.expectedObservation,
                kind: 'draft',
              },
            }
            parentRef = originalRef
            preflight = { ...preflight, applied: { originalRef, ...repair.detail } }
            candidate = repair.program
            // 候选已经经过同一个 script.check 与静态校验；原来的整批发布闸门仍然有效。
            check = repair.check
          } else suggestedEdits = repair?.edits
        }
      }
      if (snapshot && script.dependencies(candidate).length)
        throw new AppError('VALIDATION', '固定纯快照派生不能调用 Kernel 能力')
      if (!check.ok) {
        version = {
          sourceRef: (await createContextReference(this.dependencies.storage, this.id)).id,
          parentRef,
          baseObservation: control.expectedObservation,
          kind: 'draft',
        }
        const receipt: ScriptControlReceipt = {
          status: 'rejected',
          executed: false,
          code: execute ? 'SCRIPT_CHECK' : 'OBSERVATION_CHECK',
          message: modelExecution
            ? prompt(this.promptLanguage, 'protocol.preflight.repair')
            : '候选代码检查失败；使用 draftRef 继续修复',
          preflight,
          suggestedEdits,
          parentRef,
          currentRef: active,
          draftRef: version.sourceRef,
          diagnostics: check.diagnostics
            .slice(0, 32)
            .map((item) => diagnosticContext(candidate!.source, item)),
        }
        return { program: candidate, version, receipt }
      }
      const baseline =
        active && !execute ? await this.resolveProgram({ sourceRef: active }, signal) : undefined
      const historicalSwitch =
        'sourceRef' in program && !program.edits && program.sourceRef !== active
      const unchanged = Boolean(
        !historicalSwitch &&
          baseline &&
          stableProgramJson(baseline) === stableProgramJson(candidate) &&
          scriptOutputs.hash(toNullable((await this.programs.version(active!))?.snapshot)) ===
            scriptOutputs.hash(toNullable(snapshot))
      )
      // 复用一次性源码和重跑观察都不增加编辑版本。
      const reuse =
        execute &&
        'sourceRef' in program &&
        stableProgramJson(await this.resolveProgram({ sourceRef: program.sourceRef }, signal)) ===
          stableProgramJson(candidate)
      const sourceRef = unchanged
        ? active!
        : reuse
          ? (program as ScriptReferenceProgram).sourceRef
          : (await createContextReference(this.dependencies.storage, this.id)).id
      version =
        unchanged || reuse
          ? undefined
          : {
              sourceRef,
              parentRef,
              baseObservation: control.expectedObservation,
              kind: execute ? 'execution' : 'observation',
              snapshot,
            }
      const edits = 'sourceRef' in program ? program.edits : undefined
      const changes = edits
        ? Array.from(new Set(edits.map((item) => item.module)), (module) => ({
            module,
            edits: edits.filter((item) => item.module === module).length,
          }))
        : []
      return {
        program: version ? candidate : undefined,
        version,
        original,
        receipt: {
          preflight,
          status: execute ? 'prepared' : unchanged ? 'unchanged' : 'updated',
          sourceRef,
          parentRef,
          changes,
          executed: false,
          effective: !execute ? ('next-model-turn' as const) : undefined,
          refresh: !execute && refresh ? true : undefined,
        },
      }
    } catch (error) {
      signal.throwIfAborted()
      // 只有确定的源码、引用或版本拒绝才形成控制回执；存储与检查后端故障仍由宿主接收原错。
      if (
        !(error instanceof AppError) ||
        ![
          'VALIDATION',
          'PERMISSION',
          'SCOPE_MISMATCH',
          'REF_NOT_FOUND',
          'SCRIPT_REF',
          'SCRIPT_EDIT',
          'SCRIPT_CONFLICT',
          'TOO_LARGE',
        ].includes(error.code)
      )
        throw error
      const failure = error as AppError & {
        editIndex?: number
        currentRef?: LooseOptional<string>
      }
      // 定位失败没有完整候选；只引用可信的旧版本。无底稿时保存请求以供诊断。
      const ref = active ?? (candidate && parentRef ? parentRef : undefined)
      const fallback = ref ? undefined : { source: '/* 控制调用在执行前被拒绝。 */' }
      const fallbackVersion = fallback
        ? {
            sourceRef: (await createContextReference(this.dependencies.storage, this.id)).id,
            baseObservation: active,
            kind: 'draft' as const,
          }
        : undefined
      return {
        program: fallback,
        version: fallbackVersion,
        receipt: {
          status: 'rejected',
          executed: false,
          code: failure.code,
          message: failure.message,
          editIndex: failure.editIndex,
          currentRef: failure.currentRef ?? active,
          sourceRef: ref ?? fallbackVersion?.sourceRef,
          parentRef: ref,
        },
      }
    }
  }

  private async prepareObservation(signal: AbortSignal): Promise<void> {
    this.registry.assertHealthy()
    await this.dependencies.tool?.refresh(signal)
    this.contextPhase = 'work'
    await this.programs.expireObservation(signal)
    await this.collectObservation(signal)
  }

  private async collectObservation(signal: AbortSignal): Promise<void> {
    this.observationResult = undefined
    this.observationImages = []
    const state = await this.programs.state()
    if (isFalse(this.config.observationPrograms)) {
      this.observationBaseline = undefined
      this.snapshotBaseline = undefined
      return
    }
    if (!state.observation) {
      this.observationBaseline = undefined
      this.snapshotBaseline = undefined
      return
    }
    if (state.health?.status === 'paused' && state.health.sourceRef === state.observation) {
      this.observationBaseline = undefined
      this.snapshotBaseline = undefined
      this.observationResult = { sessionId: this.id, id: state.health.lastResult }
      const saved = await this.context.read(this.observationResult, { limit: 1 })
      const raw = await this.dependencies.storage.get(this.id, saved.record.objectId)
      const executionId = raw ? JSON.parse(raw).executionId : undefined
      if (executionId)
        await this.programs.observationCollection({
          status: 'paused',
          reason: state.health.reason ?? 'paused',
          sourceRef: state.observation,
          resultRef: state.health.lastResult,
          executionId,
          observedAt: saved.record.createdAt,
          ageMs: Math.max(0, Date.now() - Date.parse(saved.record.createdAt)),
          probeMs: 0,
        })
      return
    }
    const version = await this.programs.version(state.observation)
    if (version?.snapshot) {
      this.observationBaseline = undefined
      await this.prepareSnapshotObservation(version, state.observationRefresh, signal)
      return
    }
    this.snapshotBaseline = undefined
    const program = this.dependencies.contextOptions?.observation
      ? await this.resolveProgram({ sourceRef: state.observation }, signal)
      : undefined
    const probeEnabled = Boolean(program)
    const probeStarted = performance.now()
    const before: ObservationProbe = program
      ? await this.probeObservation(program, signal)
      : { kind: 'unknown', reason: 'collect-every-turn' }
    let probeMs = probeEnabled ? performance.now() - probeStarted : 0
    const baseline = this.observationBaseline
    const maxAge = this.dependencies.contextOptions?.observation?.maxAgeMs
    const same =
      baseline &&
      before.kind === 'versioned' &&
      baseline.sourceRef === state.observation &&
      baseline.sourceHash === before.sourceHash &&
      baseline.inputHash === before.inputHash &&
      baseline.scopeFingerprint === before.scopeFingerprint &&
      baseline.providerId === before.providerId &&
      baseline.token === before.token
    const ageMs = baseline ? Math.max(0, Date.now() - Date.parse(baseline.observedAt)) : 0
    let reason = state.observationRefresh
      ? 'refresh-requested'
      : before.kind === 'unknown'
        ? before.reason
        : !baseline
          ? 'no-current-process-baseline'
          : !same
            ? 'identity-or-version-changed'
            : !isUndefined(maxAge) && ageMs > maxAge
              ? 'max-age'
              : 'stable-version'
    if (same && program && !state.observationRefresh && (isUndefined(maxAge) || ageMs <= maxAge)) {
      try {
        const images = await this.restoreObservationImages(baseline.resultRef, signal)
        const recheckStarted = performance.now()
        const recheck = await this.probeObservation(program, signal)
        probeMs += performance.now() - recheckStarted
        if (
          recheck.kind === 'versioned' &&
          recheck.sourceHash === before.sourceHash &&
          recheck.inputHash === before.inputHash &&
          recheck.scopeFingerprint === before.scopeFingerprint &&
          recheck.providerId === before.providerId &&
          recheck.token === before.token
        ) {
          this.observationResult = { sessionId: this.id, id: baseline.resultRef }
          this.observationImages = images
          await this.programs.observationCollection({
            status: 'reused',
            reason: 'stable-version',
            sourceRef: state.observation,
            resultRef: baseline.resultRef,
            executionId: baseline.executionId,
            observedAt: baseline.observedAt,
            ageMs,
            probeMs,
          })
          return
        }
        reason = recheck.kind === 'unknown' ? recheck.reason : 'version-changed-during-restore'
      } catch (error) {
        signal.throwIfAborted()
        if (
          !['NOT_FOUND', 'OBJECT_MISSING', 'REF_NOT_FOUND'].includes(
            (error as { code?: string }).code ?? ''
          )
        )
          throw error
        reason = 'attachment-or-result-unavailable'
      }
    }
    this.observationBaseline = undefined
    const result = (await this.launch(
      { sourceRef: state.observation },
      signal,
      'observe'
    )) as ScriptExecutionReceipt
    const afterStarted = performance.now()
    const after: ObservationProbe = program
      ? await this.probeObservation(program, signal)
      : { kind: 'unknown', reason: 'collect-every-turn' }
    if (probeEnabled) probeMs += performance.now() - afterStarted
    const ref = this.observationResult!
    const saved = await this.context.read(ref, { limit: 1 })
    const persisted = await this.dependencies.storage.get(this.id, saved.record.objectId)
    if (isNull(persisted)) throw new AppError('NOT_FOUND', '观察结果缺失')
    const executionId = JSON.parse(persisted).executionId as string
    const health = (await this.programs.state()).health
    const complete =
      result.checked &&
      !result.result.failed &&
      !result.result.unsettled?.length &&
      !result.output?.issues.length &&
      health?.sourceRef === state.observation &&
      health.status === 'healthy'
    if (
      complete &&
      before.kind === 'versioned' &&
      after.kind === 'versioned' &&
      before.sourceHash === after.sourceHash &&
      before.inputHash === after.inputHash &&
      before.scopeFingerprint === after.scopeFingerprint &&
      before.providerId === after.providerId &&
      before.token === after.token
    ) {
      this.observationBaseline = {
        sourceRef: state.observation,
        sourceHash: after.sourceHash,
        inputHash: after.inputHash,
        scopeFingerprint: after.scopeFingerprint,
        providerId: after.providerId,
        token: after.token,
        resultRef: ref.id,
        executionId,
        observedAt: saved.record.createdAt,
      }
    } else if (!complete) reason = 'collection-incomplete'
    else if (after.kind === 'unknown') reason = after.reason
    else if (before.kind === 'versioned') reason = 'version-changed-during-collection'
    await this.programs.observationCollection(
      {
        status: 'collected',
        reason,
        sourceRef: state.observation,
        resultRef: ref.id,
        executionId,
        observedAt: saved.record.createdAt,
        ageMs: Math.max(0, Date.now() - Date.parse(saved.record.createdAt)),
        probeMs,
      },
      state.observationRefresh
    )
  }

  private async snapshotIdentity(
    version: ScriptProgramVersion,
    signal: AbortSignal
  ): Promise<string> {
    const plan = version.snapshot!
    if ((await this.programs.state()).observation !== version.sourceRef)
      throw new AppError('CONFLICT', '当前快照观察版本已经变化')
    const provider = this.dependencies.contextOptions?.snapshots?.find(
      (item) => item.id === plan.provider
    )
    if (!provider || !this.dependencies.allowedModules().includes(provider.moduleId))
      throw new AppError('PERMISSION', '当前会话没有该纯快照提供者')
    if (provider.revision !== plan.revision)
      throw new AppError('UNAVAILABLE', '固定快照计划已经升级，重新登记当前计划')
    const program = await this.resolveProgram({ sourceRef: version.sourceRef }, signal)
    if (program.source !== provider.source)
      throw new AppError('UNAVAILABLE', '固定派生源码已经变化，重新登记当前计划')
    let incarnation = this.snapshotProviders.get(provider)
    if (!incarnation) {
      incarnation = crypto.randomUUID()
      this.snapshotProviders.set(provider, incarnation)
    }
    const snapshot = await this.dependencies.storage.selectSnapshot(this.id, [
      { title: 'search:history-reset', latest: true },
    ])
    const metadata = snapshot && ('metadata' in snapshot ? snapshot.metadata : snapshot)
    signal.throwIfAborted()
    return scriptOutputs.hash({
      plan,
      incarnation,
      source: provider.source,
      module: this.dependencies.kernel.bind(this.id, provider.moduleId),
      modules: [...this.dependencies.allowedModules()].sort(),
      task: metadata?.task?.id,
      taskStarted: metadata?.task?.startedSequence,
      reset:
        snapshot?.records.findLast((item) => item.title === 'search:history-reset')?.sequence ?? 0,
    })
  }

  private async prepareSnapshotObservation(
    version: ScriptProgramVersion,
    refresh: Optional<string>,
    signal: AbortSignal
  ): Promise<void> {
    const source = { sessionId: this.id, id: version.sourceRef }
    const captureExecutionId = crypto.randomUUID()
    const captureStarted = performance.now()
    await this.context.append(
      {
        kind: 'audit',
        title: `script:execution:${captureExecutionId}`,
        body: JSON.stringify({
          executionId: captureExecutionId,
          taskId: (await this.view.inspect())?.id,
          mode: 'observe',
          kind: 'snapshot-capture',
        }),
        sources: [source],
      },
      signal
    )
    let receipt: Optional<InvocationReceipt>
    let capture: Optional<SnapshotObservationCapture>
    let failure: Optional<AppError>
    let identity: Optional<string>
    let historyScope: Optional<string>
    try {
      identity = await this.snapshotIdentity(version, signal)
      historyScope = await this.observationScope(signal)
      const provider = this.dependencies.contextOptions!.snapshots!.find(
        (item) => item.id === version.snapshot!.provider
      )!
      const input = provider.prepare(version.snapshot!.plan, version.snapshot!.input)
      receipt = await this.dependencies.kernel.invoke(
        {
          mode: 'observe',
          id: `${captureExecutionId}:1`,
          sessionId: this.id,
          executionId: captureExecutionId,
          binding: this.dependencies.kernel.bind(this.id, provider.moduleId),
          operation: provider.operation,
          input,
        },
        signal
      )
      if (
        receipt.outcome !== 'succeeded' ||
        receipt.effect !== 'none' ||
        !receipt.observation?.completed ||
        receipt.attachments?.length
      )
        throw new AppError(
          receipt.error?.code ?? 'UNAVAILABLE',
          receipt.error?.message ?? '快照捕获没有完整收束'
        )
      capture = completeSnapshot(receipt.value)
      if (identity !== (await this.snapshotIdentity(version, signal)))
        throw new AppError('CONFLICT', '捕获期间快照任务、授权或提供者绑定已经变化')
    } catch (error) {
      failure = AppError.from(error)
      Log.tag('ActRuntime').debug('快照捕获失败，保存领域回执后重新采集', { error })
    }
    const captureMs = performance.now() - captureStarted
    const checkedAt =
      capture?.checkedAt ?? receipt?.lifecycle?.settledAt ?? new Date().toISOString()
    const captureResult = await this.context.append({
      kind: 'audit',
      title: `script:${captureExecutionId}:result`,
      body: JSON.stringify({
        executionId: captureExecutionId,
        mode: 'observe',
        kind: 'snapshot-capture',
        checked: true,
        capture:
          !failure && capture
            ? {
                complete: capture.complete,
                providerId: capture.providerId,
                fingerprint: capture.fingerprint,
                checkedAt: capture.checkedAt,
                readRequests: capture.readRequests,
                materialBytes: capture.materialBytes,
              }
            : undefined,
        result: failure ? { failed: { code: failure.code, message: failure.message } } : {},
        timing: { durationMs: captureMs },
        invocationId: receipt?.invocation.id,
        diagnostic: receipt?.diagnostic,
      }),
      sources: [source],
    })
    let failedCost: Optional<{ readRequests: number; materialBytes: number }>
    if (receipt?.diagnostic?.code === 'PROJECT_SNAPSHOT_COST') {
      try {
        failedCost = JSON.parse(receipt.diagnostic.message)
      } catch (error) {
        Log.tag('ActRuntime').debug('快照计量诊断无法解析，保留成本未知', { error })
      }
    }
    const metrics = {
      captureExecutionId,
      captureResultRef: captureResult.ref.id,
      checkedAt,
      captureMs,
      readRequests: capture?.readRequests ?? failedCost?.readRequests,
      materialBytes: capture?.materialBytes ?? failedCost?.materialBytes,
      deriveMs: 0,
      derived: false,
      reused: false,
    }
    if (
      !failure &&
      capture &&
      receipt &&
      !isUndefined(historyScope) &&
      historyScope === (await this.observationScope(signal))
    )
      await this.programs.recordObservationSnapshot(
        {
          sourceRef: version.sourceRef,
          fingerprint: scriptOutputs.hash(capture.value),
          scopeFingerprint: historyScope!,
          observedAt: capture.checkedAt,
          chars: JSON.stringify(capture.value).length,
          locator: {
            kind: 'capture',
            captureRef: captureResult.ref,
            invocationId: receipt.invocation.id,
          },
          captureRef: captureResult.ref,
        },
        signal
      )
    if (failure || !capture || !identity) {
      this.snapshotBaseline = undefined
      this.observationResult = captureResult.ref
      await this.programs.observeHealth(
        version.sourceRef,
        captureResult.ref.id,
        false,
        !receipt || receipt.effect !== 'none'
      )
      await this.programs.observationCollection(
        {
          status: 'collected',
          reason: 'snapshot-capture-failed',
          sourceRef: version.sourceRef,
          resultRef: captureResult.ref.id,
          executionId: captureExecutionId,
          observedAt: checkedAt,
          ageMs: 0,
          probeMs: 0,
          snapshot: metrics,
        },
        refresh
      )
      signal.throwIfAborted()
      return
    }
    const fingerprint = scriptOutputs.hash(capture.value)
    const baseline = this.snapshotBaseline
    let reason = refresh
      ? 'refresh-requested'
      : !baseline
        ? 'no-current-process-baseline'
        : 'snapshot-value-or-identity-changed'
    if (
      !refresh &&
      baseline?.sourceRef === version.sourceRef &&
      baseline.identity === identity &&
      baseline.providerId === capture.providerId &&
      baseline.fingerprint === fingerprint
    ) {
      try {
        const images = await this.restoreObservationImages(baseline.resultRef, signal)
        if (identity === (await this.snapshotIdentity(version, signal))) {
          this.observationResult = { sessionId: this.id, id: baseline.resultRef }
          this.observationImages = images
          await this.programs.observationCollection({
            status: 'reused',
            reason: 'same-complete-snapshot-value',
            sourceRef: version.sourceRef,
            resultRef: baseline.resultRef,
            executionId: baseline.executionId,
            observedAt: baseline.observedAt,
            ageMs: Math.max(0, Date.now() - Date.parse(baseline.observedAt)),
            probeMs: 0,
            snapshot: { ...metrics, reused: true },
          })
          return
        }
        throw new AppError('CONFLICT', '恢复派生结果期间快照身份已经变化')
      } catch (error) {
        signal.throwIfAborted()
        if (
          !['NOT_FOUND', 'OBJECT_MISSING', 'REF_NOT_FOUND'].includes(
            (error as { code?: string }).code ?? ''
          )
        )
          throw error
        reason = 'attachment-or-result-unavailable'
      }
    }
    this.snapshotBaseline = undefined
    const deriveStarted = performance.now()
    const program = await this.resolveProgram({ sourceRef: version.sourceRef }, signal)
    const executionId = crypto.randomUUID()
    const result = await this.perform(
      { ...program, input: { plan: version.snapshot!.input, capture: capture.value } },
      signal,
      'observe',
      undefined,
      source,
      executionId
    )
    const deriveMs = performance.now() - deriveStarted
    const resultRef = this.observationResult!.id
    const health = (await this.programs.state()).health
    const complete =
      result.checked &&
      !result.result.failed &&
      !result.result.unsettled?.length &&
      !result.output?.issues.length &&
      health?.sourceRef === version.sourceRef &&
      health.status === 'healthy'
    if (complete && identity === (await this.snapshotIdentity(version, signal)))
      this.snapshotBaseline = {
        sourceRef: version.sourceRef,
        identity,
        providerId: capture.providerId,
        fingerprint,
        executionId,
        resultRef,
        observedAt: checkedAt,
      }
    else reason = 'snapshot-derivation-incomplete'
    await this.programs.observationCollection(
      {
        status: 'collected',
        reason,
        sourceRef: version.sourceRef,
        resultRef,
        executionId,
        observedAt: checkedAt,
        ageMs: Math.max(0, Date.now() - Date.parse(checkedAt)),
        probeMs: 0,
        snapshot: { ...metrics, deriveMs, derived: true },
      },
      refresh
    )
  }

  private async probeObservation(
    program: CodeProgramRequest,
    signal: AbortSignal
  ): Promise<ObservationProbe> {
    const options = this.dependencies.contextOptions?.observation
    if (!options) return { kind: 'unknown', reason: 'collect-every-turn' }
    if (this.dependencies.runner.environment === 'node' && !options.reuse.coversNativeIO)
      return { kind: 'unknown', reason: 'native-process-dependencies' }
    if (this.pendingObservationProbe) return { kind: 'unknown', reason: 'probe-still-settling' }
    signal.throwIfAborted()
    const controller = new AbortController()
    const cancel = (): void => controller.abort(signal.reason ?? this.lifetime.signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    this.lifetime.signal.addEventListener('abort', cancel, { once: true })
    const timers = new TimerScope({ name: 'RuntimeSession.observationProbe' })
    timers.after(options.probeTimeoutMs ?? ObservationReuseLimits.probeTimeoutMs, () =>
      controller.abort(createTimeoutError('观察代次探测超时'))
    )
    let onAbort = (): void => {}
    const aborted = new Promise<ObservationProbe>((resolve) => {
      onAbort = () => resolve({ kind: 'unknown', reason: 'probe-timeout-or-cancelled' })
      controller.signal.addEventListener('abort', onAbort, { once: true })
    })
    const pending = Promise.resolve()
      .then(async (): Promise<ObservationProbe> => {
        const scope = await this.observationScopeToken(controller.signal)
        controller.signal.throwIfAborted()
        if (!isString(scope) || !scope || scope.length > ObservationReuseLimits.identityChars)
          return { kind: 'unknown', reason: 'scope-unknown' }
        const snapshot = await this.dependencies.storage.selectSnapshot(this.id, [
          { title: 'search:history-reset', latest: true },
        ])
        controller.signal.throwIfAborted()
        const metadata = snapshot && ('metadata' in snapshot ? snapshot.metadata : snapshot)
        const modules = [...this.dependencies.allowedModules()]
          .sort()
          .map((moduleId) => this.dependencies.kernel.describe(moduleId).binding)
        const fingerprint = {
          sourceHash: scriptOutputs.hash({
            source: program.source,
            modules: program.modules,
            language: program.language ?? 'node',
          }),
          inputHash: scriptOutputs.hash({ input: program.input, blobs: program.blobs }),
          scopeFingerprint: scriptOutputs.hash({
            task: metadata?.task?.id,
            taskStarted: metadata?.task?.startedSequence,
            reset:
              snapshot?.records.findLast((record) => record.title === 'search:history-reset')
                ?.sequence ?? 0,
            modules,
            scope,
          }),
        }
        const result = await options.reuse.probe(
          { sessionId: this.id, ...fingerprint },
          controller.signal
        )
        controller.signal.throwIfAborted()
        if (result?.kind !== 'versioned') return { kind: 'unknown', reason: 'dependencies-unknown' }
        if (
          !isString(result.providerId) ||
          !result.providerId ||
          result.providerId.length > ObservationReuseLimits.identityChars ||
          !isString(result.token) ||
          !result.token ||
          result.token.length > ObservationReuseLimits.identityChars
        )
          return { kind: 'unknown', reason: 'version-invalid' }
        return {
          kind: 'versioned',
          ...fingerprint,
          providerId: result.providerId,
          token: result.token,
        }
      })
      .catch((): ObservationProbe => ({ kind: 'unknown', reason: 'probe-failed' }))
    this.pendingObservationProbe = pending
    void pending.finally(() => {
      if (this.pendingObservationProbe === pending) this.pendingObservationProbe = undefined
    })
    try {
      const result = await Promise.race([pending, aborted])
      signal.throwIfAborted()
      this.lifetime.signal.throwIfAborted()
      return result
    } finally {
      timers.dispose()
      controller.signal.removeEventListener('abort', onAbort)
      signal.removeEventListener('abort', cancel)
      this.lifetime.signal.removeEventListener('abort', cancel)
    }
  }

  private async restoreObservationImages(
    resultRef: string,
    signal: AbortSignal
  ): Promise<readonly ModelImage[]> {
    const ref = { sessionId: this.id, id: resultRef }
    await this.dependencies.tool?.authorizeReference(ref, signal)
    const result = await this.context.read(ref, { limit: 1 })
    const raw = await this.dependencies.storage.get(this.id, result.record.objectId)
    if (isNull(raw)) throw new AppError('NOT_FOUND', '观察结果缺失')
    const saved = JSON.parse(raw) as { attachments?: readonly ContextRef[] }
    const images: ModelImage[] = []
    for (const attachment of saved.attachments ?? []) {
      signal.throwIfAborted()
      await this.dependencies.tool?.authorizeReference(attachment, signal)
      const record = await this.context.read(attachment, { limit: 1 })
      const image = await this.dependencies.storage.get(this.id, record.record.objectId)
      if (isNull(image)) throw new AppError('NOT_FOUND', '观察图像缺失')
      images.push(JSON.parse(image) as ModelImage)
    }
    return images
  }

  private async acknowledge(request: ModelTurnRequest, signal: AbortSignal): Promise<void> {
    this.acceptedWork = undefined
    const material = request.materials.findLast((item) => item.origin === 'runtime-view')
    if (material) {
      const frame = JSON.parse(material.text)
      if (this.dependencies.automatic && frame.partitions.task.plan)
        this.acceptedWork = historyWork(frame.partitions.runtime, frame.partitions.task.plan)
      this.dependencies.tool?.acknowledge?.(frame.partitions.runtime.modelTool)
      this.expectedObservation = toNullable(frame.partitions.observation.sourceRef)
      if (frame.frameId && request.mode !== 'maintenance') {
        this.acceptedGoalRevision = frame.partitions.runtime.goal?.revision
        this.acceptedChildren = frame.partitions.runtime.children
        const work = frame.partitions.runtime.work
        const steps: TaskPlan['steps'] = frame.partitions.task.plan?.steps ?? []
        // 仅在上一帧明确给出唯一独立步骤时合并它的缺省执行，绝不代替模型改计划。
        const pending = steps.flatMap((step, index) =>
          step.status === 'pending' && work?.ready?.includes(index + 1) ? [index + 1] : []
        )
        const focus = work?.focus
        this.dispatchedStep =
          pending.length === 1 &&
          (!focus || (focus.action === 'verify' && 'step' in focus && focus.step === pending[0]))
            ? pending[0]
            : undefined
        await this.programs.consume(frame.frameId, signal)
        // 后续工作帧只复核本次已实际交付的键和版本，不增加候选，不保留原文。
        const delivered: readonly { id: string; revision: string }[] =
          frame.partitions.runtime.recalledMemory ?? []
        this.conventionTopics = this.conventionTopics.flatMap((topic) => {
          const summary = topic.summary
          if (summary)
            return delivered.some(
              (item) => item.id === summary.id && item.revision === summary.revision
            )
              ? [topic]
              : []
          const prefix = topic.scope + ':'
          const revisions = new Map(
            delivered
              .filter((item) => item.id.startsWith(prefix))
              .map((item) => [item.id.slice(prefix.length), item.revision] as const)
          )
          return revisions.size ? [{ ...topic, delivered: revisions }] : []
        })
        for (const item of frame.partitions.runtime.decisions ?? []) {
          const current = this.decisions.get(item.executionId)
          if (current?.revision === item.revision) this.decisions.delete(item.executionId)
        }
        const routes =
          request.dynamic &&
          frame.partitions.runtime.toolRoutes?.flatMap(
            (route: { module?: string; modules?: string[]; operation: string }) =>
              (route.modules ?? (route.module ? [route.module] : [])).map((module) => ({
                module,
                operation: route.operation,
              }))
          )
        this.acceptedDecision = await this.memory.acknowledge(
          frame.frameId,
          signal,
          request,
          routes,
          routes?.some(({ module, operation }: { module: string; operation: string }) =>
            this.routing.advice?.operations.some(
              (o) => o.module === module && o.operation === operation
            )
          )
            ? this.routing.advice?.requestId
            : this.routing.peer &&
                routes?.some(
                  ({ module, operation }: { module: string; operation: string }) =>
                    module === 'velaros:sessions' && operation === 'ask'
                )
              ? this.routing.peer.requestId
              : undefined
        )
        if (routes?.length) {
          deliveredAdvice(this.routing, routes)
          this.routing.peer = undefined
          rememberToolRoutes(this.seenOperations, routes)
        }
        if (frame.partitions.runtime.stores)
          await this.dependencies.stores?.acknowledge(frame.partitions.runtime.stores)
      }
    }
  }

  private launch(
    program: CodeProgramRequest | ScriptReferenceProgram,
    signal: Optional<AbortSignal>,
    mode: 'execute' | 'observe',
    turns?: ScriptRetention,
    executionId: string = crypto.randomUUID(),
    parentRef?: string,
    basis?: LooseOptional<ModelView>,
    timeoutMs?: number,
    executionControl?: NativeExecutionControl
  ): Promise<CodeSurfaceOutcome> {
    if (this.closed || this.registry.activeNow(executionId))
      return Promise.reject(new AppError('CLOSED', '会话已关闭或执行身份已占用'))
    const controller = new AbortController()
    const cancel = (): void => controller.abort(signal?.reason)
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    const pending = this.resolveProgram(program, controller.signal).then((resolved) =>
      this.perform(
        resolved,
        controller.signal,
        mode,
        turns,
        'sourceRef' in program ? { sessionId: this.id, id: program.sourceRef } : undefined,
        executionId,
        parentRef,
        basis,
        timeoutMs,
        executionControl
      )
    )
    this.registry.activate(executionId, pending, controller)
    void pending
      .finally(() => {
        this.registry.finish(executionId)
        signal?.removeEventListener('abort', cancel)
      })
      .catch(() => {
        Log.tag('ActRuntime').debug('RuntimeSession 已进入异常处理或降级分支')
      })
    return pending
  }

  private async readExecution(
    input: ExecutionRead,
    signal: AbortSignal
  ): Promise<ExecutionSnapshot> {
    signal.throwIfAborted()
    if (!isString(input.executionId) || !input.executionId || input.executionId.length > 256)
      throw new AppError('VALIDATION', '执行身份无效')
    // ProgramContext 的状态按当前 task.startedSequence 和重置水位过滤。
    const job = (await this.programs.state()).jobs?.find(
      (item) => item.executionId === input.executionId
    )
    if (!job) throw new AppError('NOT_FOUND', '当前任务没有这个执行')
    const status =
      ['queued', 'running'].includes(job.status) && !this.executionQueue.controller(job.executionId)
        ? 'unknown'
        : job.status
    const output = this.executionProgress.current(job.executionId) ??
      job.output ?? { chunks: [], totalChars: 0 }
    const snapshot: ExecutionSnapshot = {
      executionId: job.executionId,
      sourceRef: job.sourceRef,
      batchId: job.batchId,
      status,
      stopRequested: !!job.stopRequested,
      complete: ['succeeded', 'failed', 'cancelled'].includes(status),
      ...readExecutionOutput(output, input.cursor, input.limit),
    }
    if (job.resultRef) return { ...snapshot, resultRef: job.resultRef }
    return snapshot
  }

  private async waitForExecution(
    input: ExecutionWait,
    caller: string,
    signal: AbortSignal
  ): Promise<ExecutionSnapshot> {
    signal.throwIfAborted()
    const { waitMs } = input
    if (
      !isUndefined(waitMs) &&
      (!Number.isInteger(waitMs) || waitMs < 1 || waitMs > ExecutionWaitLimits.maxMs)
    )
      throw new AppError('VALIDATION', `waitMs 必须是 1..${ExecutionWaitLimits.maxMs} 的整数`)
    if (input.executionId === caller) throw new AppError('VALIDATION', '程序不能等待当前调用自身')
    const snapshot = await this.readExecution(input, signal)
    signal.throwIfAborted()
    const pending = this.registry.pending(input.executionId)
    if (snapshot.complete || snapshot.status === 'unknown' || !pending) return snapshot
    // 只订阅已有作业；只有明确指定等待窗口才启动计时器。取消订阅不取消目标。
    const settled = pending.then(
      () => {},
      () => {}
    )
    if (isUndefined(waitMs)) {
      await waitWithSignal(settled, signal)
    } else {
      const timers = new TimerScope({ name: 'RuntimeSession.executionWait' })
      try {
        await Promise.race([settled, timers.sleep(waitMs, { signal })])
      } finally {
        timers.dispose()
      }
    }
    signal.throwIfAborted()
    return this.readExecution(input, signal)
  }

  private async invokeBatch(
    input: ScriptProtocolSubmission,
    signal: AbortSignal,
    acceptedTurnId: string,
    calls: readonly ModelToolCall[] = [],
    waitSignal?: AbortSignal
  ): Promise<
    | boolean
    | { succeeded: boolean; results: readonly ModelToolResult[]; delivery: 'history' | 'dynamic' }
  > {
    const control = scriptControlIdentity(
      this.id,
      acceptedTurnId,
      'script-batch',
      input,
      this.expectedObservation
    )
    const identities = input.executions.map((execution, index) => {
      const { retainTurns: _retain, timeoutMs: _timeout, ...program } = execution.program
      return scriptControlIdentity(
        this.id,
        `${acceptedTurnId}:${index}`,
        'execute',
        program,
        this.expectedObservation
      ).id
    })
    const succeeded = await this.executeBatch(input, signal, acceptedTurnId, waitSignal)
    if (!calls.length) return succeeded
    const receipt = await this.programs.receipt(control)
    const jobs = (await this.programs.state()).jobs ?? []
    let executionIndex = 0
    return {
      succeeded,
      delivery: isEmpty(input.executions) && !isUndefined(input.observe) ? 'dynamic' : 'history',
      results: calls.map((call) => {
        if (
          !isUndefined(input.plan) &&
          isEmpty(input.executions) &&
          call.name === nativeToolName('execute', this.config)
        )
          return { id: call.id, name: call.name, output: { planUpdated: succeeded } }
        const executionId =
          call.name === nativeToolName('execute', this.config)
            ? identities[executionIndex++]
            : undefined
        const execution = executionId
          ? receipt?.executions?.find((item) => item.executionId === executionId)
          : call.name === nativeToolName('observe', this.config)
            ? receipt?.observe
            : undefined
        const job = jobs.find((item) => item.executionId === executionId)
        const resultRef =
          execution && 'resultRef' in execution ? execution.resultRef : job?.resultRef
        // 回执绑定稳定执行身份；进行中的副作用只能报告未知，不能以批次未收尾推断无效果。
        const output = resultRef
          ? { status: 'recorded', resultRef, executionId: execution?.executionId ?? executionId }
          : {
              status: job?.status ?? receipt?.status ?? 'unknown',
              ...(job ? { batchId: job.batchId, sourceRef: job.sourceRef } : {}),
              receipt: toNullable(execution),
              effect: job
                ? job.status === 'queued'
                  ? 'none'
                  : 'unknown'
                : receipt && !receipt.executed
                  ? 'none'
                  : 'unknown',
            }
        if (!resultRef && executionId) Object.assign(output, { executionId })
        return { id: call.id, name: call.name, output }
      }),
    }
  }

  private async executeBatch(
    input: ScriptProtocolSubmission,
    signal: AbortSignal,
    acceptedTurnId: string,
    waitSignal?: AbortSignal
  ): Promise<boolean> {
    // 在异步准备之前记录并行工作；准备期间完成的事件也必须唤醒本次等待。
    // wait 自己会交付目标结果，不能让目标或其批次收尾抢先触发另一次模型请求。
    const waiting = input.executions.find((item) => item.control?.kind === 'wait')?.control
    const earlier = this.registry.ids()
    const control = scriptControlIdentity(
      this.id,
      acceptedTurnId,
      'script-batch',
      input,
      this.expectedObservation
    )
    try {
      const [turnId, responseId] = acceptedTurnId.split(':')
      const dispatch = await this.context.append(
        {
          kind: 'audit',
          title: 'script:dispatch',
          body: JSON.stringify({ turnId, responseId, controlId: control.id }),
          sources: [
            { sessionId: this.id, id: turnId },
            { sessionId: this.id, id: responseId },
          ],
        },
        signal
      )
      this.executionQueue.check(input.executions)
      const task = await this.view.inspect()
      if (!isUndefined(input.plan) && (this.dependencies.tool || !task?.id || !task.lease))
        throw new AppError('PERMISSION', '只有当前主任务或业务子任务能维护计划')
      const saved = await this.programs.receipt(control)
      if (saved) {
        recoverScriptSubmission(saved, control)
        return saved.status !== 'rejected'
      }
      const historyOwner =
        input.observe && 'history' in input.observe
          ? await this.programs.observationDeliveryOwner(signal, dispatch.ref)
          : undefined
      const observe = isNull(input.observe)
        ? { receipt: { status: 'cleared' as const, executed: false } }
        : input.observe
          ? await this.prepareProgram(input.observe, control, signal, false, historyOwner)
          : undefined
      const basis = toNullable(task?.view)
      const executions: PreparedScript[] = []
      for (let index = 0; index < input.executions.length; index++) {
        const {
          retainTurns: _retain,
          timeoutMs: _timeout,
          ...program
        } = input.executions[index].program
        const child = scriptControlIdentity(
          this.id,
          `${acceptedTurnId}:${index}`,
          'execute',
          program,
          this.expectedObservation
        )
        const prepared = await this.prepareProgram(
          program,
          child,
          signal,
          true,
          undefined,
          input.executions[index].control
            ? undefined
            : input.executions.length === 1 && isUndefined(input.observe)
              ? 'single'
              : 'batch',
          input.executions[index].sourceAssertion
        )
        executions.push({ ...prepared, receipt: { ...prepared.receipt, executionId: child.id } })
      }
      const rejected = executions.filter((item) => item.receipt.status === 'rejected')
      const preparedCount = executions.filter((item) => item.receipt.status === 'prepared').length
      const observeRejected = observe?.receipt.status === 'rejected'
      const receipt: ScriptSubmissionReceipt = {
        status:
          preparedCount > 0
            ? 'prepared'
            : !isEmpty(rejected) || observeRejected
              ? 'rejected'
              : !isEmpty(executions)
                ? 'prepared'
                : 'completed',
        executed: false,
        observe: observe ? observe.receipt : undefined,
        // 单项预检失败只拒绝该段，同批已通过的程序继续执行。
        executions: executions.map((item) => item.receipt),
      }
      const ids = executions.map((item) => item.receipt.executionId!)
      const plan = input.plan ? bindWorkPlan(task!.id!, input.plan, ids) : task?.plan
      const hasParallel = this.registry.busy(true)
      const independent =
        hasParallel &&
        !!plan?.steps.length &&
        input.executions.length === 1 &&
        !input.executions[0].control &&
        input.executions[0].async !== false &&
        input.executions[0].async !== 'service' &&
        !!this.dispatchedStep
      const planOnly =
        hasParallel && !ids.length && !!input.plan?.some((step) => step.waitFor?.length)
      // 多个脚本默认并行；只有显式 async:false 才等待前序完成。单个普通脚本仍等待结果。
      const parallel =
        ids.length > 0 &&
        input.executions.every((item) =>
          input.executions.length > 1
            ? item.async !== false && item.async !== 'service'
            : item.async === true
        )
      const join =
        (parallel || independent || planOnly) &&
        isUndefined(input.observe) &&
        !this.dependencies.tool
      const wakeForWork = join
        ? workWake(
            plan,
            [...earlier, ...ids],
            this.acceptedChildren,
            plan?.steps.some((step) => step.waitFor?.length)
              ? (await this.programs.state()).receipts
              : undefined,
            independent && !input.plan ? this.dispatchedStep : undefined
          )
        : undefined
      const published = await this.programs.publish(
        [...(observe ? [observe] : []), ...executions],
        control,
        receipt,
        !observeRejected && !isUndefined(observe),
        !isEmpty(rejected) || observeRejected,
        signal,
        !isUndefined(input.plan)
          ? {
              goalRevision: this.acceptedGoalRevision,
              leaseId: task!.lease!.id,
              plan: plan!,
            }
          : undefined,
        true,
        input.observationTurns
      )
      if (!published.claimed) {
        recoverScriptSubmission(published.receipt, control)
        return published.receipt.status !== 'rejected'
      }
      if (preparedCount === 0 && (!isEmpty(rejected) || observeRejected)) return false
      if (observe && !('history' in observe && observe.history))
        this.expectedObservation = toNullable(observe.receipt.sourceRef)
      const awaitBatch = async () => {
        // 安装订阅前完成的旧工作必须交付，不能被本批仍在运行的任务掩盖。
        const foreground = new Set(
          ids.filter((_, index) => {
            if (executions[index].receipt.status === 'rejected') return false
            const mode = input.executions[index].async
            return (
              mode === false ||
              (mode !== true && mode !== 'service' && input.executions.length === 1)
            )
          })
        )
        const ready = wakeForWork?.() ?? !foreground.size
        if (
          !ready &&
          ![...earlier].some((id) => id !== waiting?.executionId && !this.registry.pending(id))
        ) {
          const finite = this.registry.ids(true)
          if (independent) finite.add(ids[0])
          await this.waitExecution(signal, {
            foreground: !join,
            steering: waitSignal,
            accept: (id, resultRef) => {
              if (id === waiting?.executionId) return false
              if (!wakeForWork) return !foreground.delete(id) || !foreground.size
              if (!resultRef || !finite.delete(id) || !finite.size) return true
              return wakeForWork(id, resultRef)
            },
          })
        }
        signal.throwIfAborted()
      }
      if (isEmpty(executions)) {
        if (planOnly) await awaitBatch()
        return true
      }
      const controller = new AbortController()
      const cancel = (): void => controller.abort(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) cancel()
      this.registry.attach(controller)
      let handedOff = false
      let failed = false
      const results: Array<ScriptControlReceipt | ScriptExecutionReceipt> = executions.map(
        (item) => item.receipt
      )
      const pending: Array<{ promise: Promise<void>; executionId: string; parallel: boolean }> = []
      const successes = new Map<string, string>()
      let start!: () => void
      const startBarrier = new Promise<void>((resolve) => {
        start = resolve
      })
      let predecessor = startBarrier
      for (let index = 0; index < executions.length; index++) {
        const item = executions[index]
        if (item.receipt.status !== 'prepared') continue
        const executionId = item.receipt.executionId!
        const sourceRef = item.receipt.sourceRef!
        const job = { executionId, sourceRef, batchId: control.id }
        const executionControl = input.executions[index].control
        const jobController = this.executionQueue.register(executionId, executionControl)
        const jobSignal = AbortSignal.any([controller.signal, jobController.signal])
        this.executionProgress.begin(executionId)
        // 显式 async:false 等待此前所有程序；默认并行项立即派发。
        // 默认并行项也须等批次登记完成后再放行，避免已启动的执行被遗漏。
        const synchronous = input.executions[index].async === false
        const gate = synchronous ? predecessor : startBarrier
        const run = async (): Promise<void> => {
          const controlTimers = input.executions[index].control
            ? new TimerScope({ name: 'RuntimeSession.executionControl' })
            : undefined
          try {
            // 排队中可单独停止，不必等前序退出。
            await waitWithSignal(gate, jobSignal)
            // 同批前序程序的运行时间不消耗后续控制程序的预算。
            const controlTimeout = input.executions[index].program.timeoutMs
            if (!isUndefined(controlTimeout))
              controlTimers?.after(controlTimeout, () =>
                jobController.abort(createTimeoutError('执行控制超时'))
              )
            await this.executionQueue.acquire(executionId, jobSignal)
            jobSignal.throwIfAborted()
            if (handedOff) {
              jobController.abort(new AppError('CANCELLED', '同批前序已交接，本程序未启动'))
              jobSignal.throwIfAborted()
            }
            await this.programs.job({ ...job, status: 'running' })
            const outcome = (await this.launch(
              { sourceRef },
              jobSignal,
              'execute',
              input.executions[index].program.retainTurns ?? ScriptLeaseLimits.defaultTurns,
              executionId,
              item.receipt.parentRef,
              basis,
              input.executions[index].program.timeoutMs,
              executionControl
            )) as ScriptExecutionReceipt
            results[index] = outcome
            const { status, failure } = executionOutcome(
              outcome,
              (await this.dependencies.journal.list(this.id, executionId)).map(
                (record) => record.receipt
              )
            )
            await this.programs.job({ ...job, status, resultRef: outcome.resultRef })
            if (!failure && status === 'succeeded' && outcome.resultRef)
              successes.set(executionId, outcome.resultRef)
            const transfer = this.transfers.get(executionId)
            if (transfer && outcome.checked && outcome.result.process?.handoff) {
              handedOff = true
              if (!jobSignal.aborted && status === 'succeeded') {
                this.decisions.set(executionId, { ...transfer, revision: ++this.decisionRevision })
                for (const notify of this.decisionWaiters) notify()
              }
            }
            if (failure) failed = true
          } catch (error) {
            Log.tag('ActRuntime').debug('RuntimeSession 已进入异常处理或降级分支')
            failed = true
            const timedOut = jobSignal.aborted && jobSignal.reason?.name === 'TimeoutError'
            const cancelled = jobSignal.aborted && !timedOut
            results[index] = {
              ...item.receipt,
              status: 'rejected',
              code: cancelled ? 'CANCELLED' : timedOut ? 'TIMEOUT' : 'SCRIPT_FAILED',
              message: error instanceof Error ? error.message : String(error),
            }
            const output = await this.context.append({
              kind: 'audit',
              title: `script:${executionId}:result`,
              body: JSON.stringify({ executionId, ...results[index] }),
              sources: [{ sessionId: this.id, id: sourceRef }],
            })
            await this.programs.add(
              output.ref,
              { sessionId: this.id, id: sourceRef },
              executionId,
              input.executions[index].program.retainTurns ?? ScriptLeaseLimits.defaultTurns
            )
            await this.programs.job({
              ...job,
              status: cancelled ? 'cancelled' : 'failed',
              resultRef: output.ref.id,
            })
          } finally {
            this.transfers.delete(executionId)
            controlTimers?.dispose()
            try {
              await this.executionProgress.finish(executionId)
            } finally {
              this.executionQueue.release(executionId)
            }
          }
        }
        // 先登记全部 Promise 和收尾，再放行；后台项可并行，后续顺序项仍等前序顺序项。
        const promise = run()
        if (synchronous) {
          predecessor = Promise.allSettled([predecessor, promise]).then(([, current]) => {
            if (current.status !== 'rejected') return
            Log.tag('ActRuntime').debug('前序脚本已失败，继续执行同批后续程序')
          })
        }
        pending.push({
          promise,
          executionId,
          parallel:
            input.executions[index].async === true ||
            (input.executions.length > 1 && isUndefined(input.executions[index].async)),
        })
      }
      // 每个执行只有一次完成通知。最后一项连同批次落盘一起收束，避免收尾再次唤醒模型。
      let remaining = pending.length
      const finalized = Promise.allSettled(pending.map((item) => item.promise))
        .then(async (settled) => {
          const failure = settled.find((item) => item.status === 'rejected')
          if (failure?.status === 'rejected') throw failure.reason
          await this.programs.finish(control, {
            ...receipt,
            status: 'completed',
            executed: results.some((item) => 'checked' in item),
            executions: results,
          })
        })
        .finally(() => {
          signal.removeEventListener('abort', cancel)
          this.registry.detach(controller)
        })
      pending.forEach(({ promise, executionId: id, parallel }) => {
        const job = promise
          .finally(() => (--remaining === 0 ? finalized : undefined))
          .catch((error) => {
            this.registry.fail(error)
          })
          .finally(() => {
            this.registry.settle(id)
            this.executionQueue.finish(id)
            if (!this.registry.failed) this.registry.notify(id, successes.get(id))
          })
        this.registry.register(id, job, parallel)
      })
      start()
      await awaitBatch()
      return !failed
    } catch (error) {
      if (signal.aborted) throw error
      // 准备、派发和收尾都可能访问存储；未知故障不能被合成的无效果材料遮蔽。
      if (
        !(error instanceof AppError) ||
        ![
          'SCRIPT_QUEUE_LIMIT',
          'SCRIPT_UNRESOLVED',
          'SCRIPT_CALL_CONFLICT',
          'SCRIPT_CONFLICT',
          'SCRIPT_BUSY',
          'SCRIPT_REF',
          'STALE_VIEW',
          'TOO_LARGE',
        ].includes(error.code)
      ) {
        this.registry.fail(error)
        throw error
      }
      const failure = error as AppError & { effect?: string }
      const executionId = crypto.randomUUID()
      const source = await this.context.append({
        kind: 'audit',
        title: `script:${executionId}`,
        body: JSON.stringify(input),
      })
      const result = await this.context.append({
        kind: 'audit',
        title: `script:${executionId}:result`,
        body: JSON.stringify({
          code: failure.code,
          message: failure.message,
          effect: failure.effect ?? 'none',
        }),
        sources: [source.ref],
      })
      await this.programs.add(result.ref, source.ref, executionId, ScriptLeaseLimits.defaultTurns)
      if (failure.effect === 'unknown') {
        await this.view.startStep(executionId, signal, true)
        await this.view.settle(
          [
            {
              id: executionId,
              executionId,
              operation: 'script.batch',
              outcome: 'unknown',
              effect: 'unknown',
              code: failure.code,
            },
          ],
          signal,
          { source: source.ref, result: result.ref }
        )
      }
      return false
    }
  }

  private async resolveProgram(
    program: CodeProgramRequest | ScriptReferenceProgram,
    signal: AbortSignal
  ): Promise<CodeProgramRequest> {
    signal.throwIfAborted()
    if ('source' in program) return program
    await this.dependencies.tool?.authorizeReference(
      { sessionId: this.id, id: program.sourceRef },
      signal
    )
    let content = await this.programs.readProgram(program.sourceRef)
    let text = content.text
    while (text.length < content.totalChars) {
      signal.throwIfAborted()
      content = await this.programs.readProgram(program.sourceRef, text.length)
      text += content.text
    }
    const saved = JSON.parse(text) as CodeProgramRequest
    if ('input' in program) Object.assign(saved, { input: program.input })
    if ('blobs' in program) Object.assign(saved, { blobs: program.blobs })
    return saved
  }

  private async perform(
    program: CodeProgramRequest,
    signal: AbortSignal,
    mode: 'execute' | 'observe' = 'execute',
    turns?: ScriptRetention,
    savedSource?: ContextRef,
    identity?: string,
    parentRef?: string,
    basis?: LooseOptional<ModelView>,
    timeoutMs?: number,
    executionControl?: NativeExecutionControl
  ): Promise<CodeSurfaceOutcome> {
    if (signal.aborted) throw new AppError('CANCELLED', '程序已取消')
    const executionId = identity ?? crypto.randomUUID()
    const observationScope = mode === 'observe' ? await this.observationScope(signal) : undefined
    const source = savedSource
      ? { ref: savedSource }
      : await this.context.append(
          { kind: 'audit', title: `script:${executionId}`, body: JSON.stringify(program) },
          signal
        )
    if (mode !== 'observe') {
      await this.view?.startStep(executionId, signal, this.modelRunning, basis)
    }
    await this.context.append(
      {
        kind: 'audit',
        title: `script:execution:${executionId}`,
        body: JSON.stringify({ executionId, taskId: (await this.view.inspect())?.id, mode }),
        sources: [source.ref],
      },
      signal
    )
    let result: Optional<CodeSurfaceOutcome>
    let failure: unknown
    let resultRef: Optional<string>
    const evaluation = this.routing.observation
    const delivered = evaluation && {
      order: ++evaluation.executions,
      keys: new Set(evaluation.operations.keys()),
    }
    const scriptStarted = performance.now()
    const deadline = this.executionDeadline()
    const maximum =
      mode === 'execute' && this.executionRunner.environment === 'node'
        ? CodeSurfaceLimits.maxExecutionTimeoutMs
        : CodeSurfaceLimits.timeoutMs
    const effectiveTimeoutMs = Math.min(
      timeoutMs ?? CodeSurfaceLimits.timeoutMs,
      maximum,
      isUndefined(deadline) ? maximum : Math.max(1, Math.floor(deadline - Date.now()))
    )
    const timing = { requestedTimeoutMs: timeoutMs, effectiveTimeoutMs }
    let durationMs = 0
    try {
      // 仅编译器验证过的空源码控制操作缩小目录；普通源码保持原有能力与动态导入。
      const modules = this.dependencies.allowedModules()
      const allowedModules = executionControl
        ? modules.filter((id) => id === ExecutionsModuleId)
        : modules
      const packages = this.dependencies.packages(allowedModules)
      const session = createKernelScriptSession({
        projectRoots: executionControl
          ? undefined
          : (this.frameProjects ?? projectRoots(frameEnvironment(this.dependencies.environment))),
        packages: executionControl
          ? packages.filter((pkg) => !isEmpty(Object.keys(pkg.exports)))
          : packages,
        allowedModules,
        runtime: this.dependencies.kernel,
        runner: executionControl
          ? controlRunner(executionControl)
          : mode === 'execute'
            ? this.executionRunner
            : this.dependencies.runner,
        sessionId: this.id,
        executionId,
        mode,
        timeoutMs: effectiveTimeoutMs,
        events: {
          decision:
            mode === 'execute' && this.modelRunning && !executionControl
              ? (event) => {
                  if (signal.aborted || !this.registry.pending(executionId))
                    throw new AppError('CANCELLED', '执行信号已失效')
                  if (event.handoff) {
                    this.decisions.delete(executionId)
                    this.transfers.set(executionId, event)
                  } else if (!this.transfers.has(executionId)) {
                    this.decisions.set(executionId, { ...event, revision: ++this.decisionRevision })
                  }
                }
              : undefined,
          logged: (text, stream) => this.executionProgress.append(executionId, text, stream),
        },
      })
      if (!isUndefined(deadline) && deadline <= Date.now())
        throw new AppError('TIMEOUT', '父任务期限已到，程序未派发')
      result = await session.run(program, signal)
    } catch (error) {
      failure = error
      if (mode !== 'observe' || signal.aborted) throw error
      result = {
        checked: true,
        result: { failed: { code: 'PROGRAM_ERROR', message: String(error) } },
      }
    } finally {
      durationMs = performance.now() - scriptStarted
      await this.dependencies.settleModelTools?.(executionId)
      if (
        mode === 'observe' &&
        result &&
        ((result.checked && result.attachments?.length) ||
          JSON.stringify(result).length > OperationLimits.observationChars)
      )
        result = {
          checked: true,
          result: {
            failed: {
              code: 'TOO_LARGE',
              message:
                'LIMIT: 观察仅接受上限内的小型状态，不支持图片；请收窄观察或在 execute 中读取材料。',
            },
          },
        }
      const attachments: ContextRef[] = []
      if (result?.checked)
        for (const image of result.attachments ?? [])
          attachments.push(
            (
              await this.context.append({
                kind: 'audit',
                title: `image:${executionId}`,
                body: JSON.stringify(image),
                sources: [source.ref],
              })
            ).ref
          )
      const persisted = result?.checked ? { ...result, attachments: undefined } : result
      const dependencies = await this.dependencies.journal.list(this.id, executionId)
      if (!this.dependencies.tool && mode === 'execute' && dependencies.length) {
        const usage = executionUsage(dependencies)
        rememberToolUsage(this.seenOperations, usage)
        if (evaluation && delivered) routingExecution(evaluation, delivered, usage)
      }
      const recoverable =
        failure ||
        !result?.checked ||
        result.result.failed ||
        result.result.unsettled?.length ||
        result.output?.issues.length ||
        dependencies.some((record) => record.receipt?.outcome !== 'succeeded')
      const observationFeedback =
        mode === 'observe'
          ? (await this.dependencies.journal.list(this.id, executionId))
              .filter(
                (record) =>
                  record.receipt?.effect !== 'none' ||
                  record.receipt?.outcome !== 'succeeded' ||
                  Boolean(record.receipt?.diagnostic)
              )
              .map((record) => ({
                id: record.prepared.id,
                operation: `${record.prepared.binding.moduleId}.${record.prepared.operation}`,
                effect: record.receipt?.effect ?? 'unknown',
                outcome: record.receipt?.outcome ?? 'unknown',
                ...(record.receipt?.observation
                  ? {
                      protection: record.receipt.observation.protection,
                      completed: record.receipt.observation.completed,
                    }
                  : {}),
                ...invocationFeedbackDetails(record.receipt),
              }))
          : undefined
      const output = await this.context.append({
        kind: 'audit',
        title: `script:${executionId}:result`,
        body: JSON.stringify({
          executionId,
          mode,
          ...(persisted ?? { error: String(failure) }),
          timing: { durationMs, ...timing },
          attachments: !isEmpty(attachments) ? attachments : undefined,
          observationFeedback: observationFeedback?.length ? observationFeedback : undefined,
          recovery:
            recoverable && dependencies.length ? failedInvocationRecovery(dependencies) : undefined,
        }),
        sources: [source.ref],
      })
      resultRef = output.ref.id
      if (mode === 'observe') {
        this.observationResult = output.ref
        this.observationImages = result?.checked ? (result.attachments ?? []) : []
        const uncertain = dependencies.filter(
          (record) =>
            !record.receipt ||
            (record.receipt.effect !== 'none' &&
              !(record.receipt.outcome === 'succeeded' && record.receipt.observation?.completed))
        )
        const success = Boolean(
          !failure &&
            result?.checked &&
            !result.result.failed &&
            !result.result.unsettled?.length &&
            !result.output?.issues.length &&
            !observationFeedback?.some((item) => item.outcome !== 'succeeded') &&
            isEmpty(uncertain)
        )
        await this.programs.observeHealth(
          source.ref.id,
          output.ref.id,
          success,
          Boolean(!isEmpty(uncertain))
        )
        if (
          success &&
          !signal.aborted &&
          !isUndefined(observationScope) &&
          !(await this.programs.version(source.ref.id))?.snapshot &&
          observationScope === (await this.observationScope(signal))
        ) {
          const value = observationResultValue(persisted)
          await this.programs.recordObservationSnapshot(
            {
              sourceRef: source.ref.id,
              fingerprint: scriptOutputs.hash(value),
              scopeFingerprint: observationScope!,
              observedAt: output.createdAt,
              chars: JSON.stringify(value).length,
              locator: { kind: 'result', resultRef: output.ref },
              resultRef: output.ref,
            },
            signal
          )
        }
        if (!isEmpty(uncertain))
          await this.view.recover(
            uncertain.map((record) => ({
              id: record.prepared.id,
              executionId,
              operation: `${record.prepared.binding.moduleId}.${record.prepared.operation}`,
              outcome: record.receipt?.outcome ?? 'unknown',
              effect: record.receipt?.effect ?? 'unknown',
              code: 'OBSERVATION_EFFECT_UNKNOWN',
            }))
          )
      }
      if (turns) await this.programs.add(output.ref, source.ref, executionId, turns)
      if (this.view && mode !== 'observe') {
        const records = await this.dependencies.journal.list(this.id, executionId)
        const feedback: ContextFeedback[] = records.map((record) => ({
          id: record.prepared.id,
          executionId,
          operation: `${record.prepared.binding.moduleId}.${record.prepared.operation}`,
          outcome: record.receipt?.outcome ?? 'unknown',
          effect: record.receipt?.effect ?? 'unknown',
          ...invocationFeedbackDetails(record.receipt),
        }))
        const failed = Boolean(
          failure ||
            !result?.checked ||
            result.result.failed ||
            result.result.unsettled?.length ||
            feedback.some((item) => item.outcome !== 'succeeded')
        )
        const effect =
          result?.checked && result.result.process?.launched
            ? failed
              ? 'partial'
              : 'committed'
            : feedback.some((item) => item.effect === 'unknown')
              ? 'unknown'
              : failed &&
                  feedback.some((item) => item.effect === 'committed' || item.effect === 'partial')
                ? 'partial'
                : feedback.some((item) => item.effect === 'committed')
                  ? 'committed'
                  : 'none'
        feedback.push({
          id: executionId,
          executionId,
          operation: 'script.execute',
          outcome: signal.aborted ? 'cancelled' : failed ? 'failed' : 'succeeded',
          effect,
          ...(failed
            ? {
                code: signal.aborted ? 'CANCELLED' : 'SCRIPT_FAILED',
                detail: '程序结果与原文已保存，可按 lastStep 引用召回',
              }
            : {}),
        })
        await this.view.settle(feedback, undefined, {
          source: source.ref,
          result: output.ref,
          attachments: !isEmpty(attachments) ? attachments : undefined,
        })
      }
    }
    return {
      ...result!,
      sourceRef: source.ref.id,
      parentRef: toOptional(parentRef),
      executionId,
      resultRef: resultRef!,
      timing,
    } as ScriptExecutionReceipt
  }

  private async currentChildren(): Promise<AgentJob[]> {
    const state = await this.dependencies.storage.load(this.id)
    const records = [
      ...new Map(
        (state?.records ?? [])
          .filter(
            (record) =>
              record.title.startsWith('act:child:') &&
              record.sequence > (state?.task?.startedSequence ?? 0)
          )
          .map((record) => [record.title, record])
      ).values(),
    ]
    return Promise.all(
      records.map(
        async (record) =>
          JSON.parse((await this.dependencies.storage.get(this.id, record.objectId))!) as AgentJob
      )
    )
  }

  /**
   * 上次停在执行中途（进程退出、崩溃、后台收尾失败）或被取消时，下一轮开始前自动按持久日志收拾，不等宿主：
   * 中断的脚本记成失败、没重跑，调用的效果照日志记（领域能核实的就核实；取消之后才落定的照实补记），
   * 没跑完的子任务记成中断。效果仍然不明的照实留在结算事实里给模型看，不挡下一步。
   */
  private async recoverInterrupted(signal: AbortSignal): Promise<void> {
    // 调用方已占有模型或宿主控制准入，但尚未派发；本次 owner 不属于待恢复的旧执行。
    const task = await this.view.inspect()
    const children = this.dependencies.agents?.pending(this.id)
      ? []
      : (await this.currentChildren()).filter((job) => ['running', 'waiting'].includes(job.status))
    if (
      !this.registry.failed &&
      task?.status !== 'executing' &&
      task?.status !== 'cancelled' &&
      isEmpty(Object.keys(task?.activeExecutions ?? {})) &&
      isEmpty(children)
    )
      return
    for (const job of children) {
      await this.recoverStored(job.sessionId, signal)
      await this.context.append(
        {
          kind: 'audit',
          title: `act:child:${job.id}`,
          body: JSON.stringify({ ...job, status: 'interrupted', pending: [] }),
        },
        signal
      )
    }
    await this.recoverStored(this.id, signal)
    this.registry.resetFailure()
  }

  private async recoverStored(id: string, signal: AbortSignal): Promise<void> {
    const context =
      id === this.id
        ? this.context
        : createContextRuntime({ sessionId: id, storage: this.dependencies.storage })
    const view =
      id === this.id
        ? this.view
        : createContextView({
            sessionId: id,
            storage: this.dependencies.storage,
            context,
            sources: this.dependencies.contextOptions?.sources ?? [],
          })
    const programs =
      id === this.id ? this.programs : new ProgramContext(id, context, this.dependencies.storage)
    if (!(await view.inspect())) return
    const release = await view.acquireRecovery()
    try {
      const task = (await view.inspect())!
      const snapshot = await this.dependencies.storage.load(id)
      const currentExecutions = new Set(task.mandatory.map((item) => item.executionId))
      for (const entry of snapshot?.records ?? [])
        if (entry.title.startsWith('script:execution:')) {
          const execution = JSON.parse((await this.dependencies.storage.get(id, entry.objectId))!)
          if (execution.taskId === task.id) currentExecutions.add(execution.executionId)
        }
      const records = (await this.dependencies.journal.list(id)).filter(
        (record) =>
          (!task.startedSequence || currentExecutions.has(record.prepared.executionId)) &&
          !(
            record.prepared.mode === 'observe' &&
            record.receipt?.outcome === 'succeeded' &&
            record.receipt.observation?.completed
          )
      )
      const feedback: ContextFeedback[] = []
      for (const record of records) {
        const checked =
          (await this.dependencies.kernel.reconcile(id, record.prepared.id, signal)) ?? record
        const resolved = checked.reconciliation
        feedback.push({
          id: checked.prepared.id,
          executionId: checked.prepared.executionId,
          operation: `${checked.prepared.binding.moduleId}.${checked.prepared.operation}`,
          outcome: resolved?.outcome ?? checked.receipt?.outcome ?? 'unknown',
          effect: resolved?.effect ?? checked.receipt?.effect ?? 'unknown',
          ...(resolved
            ? {
                code: 'RECOVERED',
                detail: [resolved.evidence, invocationFeedbackDetails(checked.receipt).detail]
                  .filter(Boolean)
                  .join('\n'),
              }
            : invocationFeedbackDetails(checked.receipt)),
        })
      }
      for (const old of task.mandatory.filter((item) => item.operation === 'script.execute')) {
        const children = feedback.filter((item) => item.executionId === old.executionId)
        if (
          old.effect === 'unknown' &&
          !isEmpty(children) &&
          children.every((item) => item.effect !== 'unknown' && item.outcome !== 'unknown')
        )
          feedback.push({
            ...old,
            effect: children.some(
              (item) => item.effect === 'committed' || item.effect === 'partial'
            )
              ? 'partial'
              : 'none',
            code: 'RECOVERED',
            detail: '子操作的效果已按日志确定，原脚本的失败事实保持',
          })
      }
      // 恢复只核对日志与保存的结果，不从进程中断位置自动续跑。
      for (const job of (await programs.state()).jobs ?? []) {
        if (!['queued', 'running', 'unknown'].includes(job.status)) continue
        const operations = feedback.filter((item) => item.executionId === job.executionId)
        const unknown = operations.some(
          (item) => item.effect === 'unknown' || item.outcome === 'unknown'
        )
        const effect = unknown
          ? 'unknown'
          : operations.some((item) => ['committed', 'partial'].includes(item.effect))
            ? 'partial'
            : 'none'
        const record = (await this.dependencies.storage.load(id))?.records.findLast(
          (item) => item.title === `script:${job.executionId}:result`
        )
        const persisted = record ? await this.dependencies.storage.get(id, record.objectId) : null
        const result = persisted ? JSON.parse(persisted) : undefined
        const succeeded = Boolean(
          result?.checked &&
            !result.result?.failed &&
            !result.result?.unsettled?.length &&
            !unknown &&
            operations.every((item) => item.outcome === 'succeeded')
        )
        let resultRef = record?.ref.id
        if (!resultRef) {
          const output = await context.append({
            kind: 'audit',
            title: `script:${job.executionId}:result`,
            body: JSON.stringify({
              executionId: job.executionId,
              code: 'INTERRUPTED',
              result: { failed: { code: 'INTERRUPTED', message: '上次执行中断，脚本没有重跑' } },
              effect,
              replayed: false,
              recovery: failedInvocationRecovery(
                records.filter((item) => item.prepared.executionId === job.executionId)
              ),
            }),
            sources: [{ sessionId: id, id: job.sourceRef }],
          })
          await programs.add(
            output.ref,
            { sessionId: id, id: job.sourceRef },
            job.executionId,
            ScriptLeaseLimits.defaultTurns
          )
          resultRef = output.ref.id
        }
        feedback.push({
          id: job.executionId,
          executionId: job.executionId,
          operation: 'script.execute',
          outcome: succeeded
            ? 'succeeded'
            : job.status === 'queued' && isEmpty(operations)
              ? 'cancelled'
              : 'failed',
          effect,
          code: 'RECOVERED',
          detail: '上次执行中断：已按持久日志收拾，脚本没有重跑',
        })
        await programs.job({
          ...job,
          resultRef,
          status: unknown
            ? 'unknown'
            : succeeded
              ? 'succeeded'
              : job.status === 'queued' && isEmpty(operations)
                ? 'cancelled'
                : 'failed',
        })
      }
      await view.recover(feedback)
    } finally {
      await release()
    }
  }

  public close(): Promise<void> {
    this.closing ??= this.shutdown()
    return this.closing
  }

  private async shutdown(): Promise<void> {
    const wasRunning = Boolean(this.registry.activeNow() || this.modelRunning || this.controls.size)
    this.closed = true
    this.lifetime.abort(new AppError('CLOSED', '会话已关闭'))
    await this.registry.drainHost()
    const failures: unknown[] = []
    try {
      await this.agent?.close()
    } catch (error) {
      Log.tag('ActRuntime').debug('RuntimeSession 已进入异常处理或降级分支')
      failures.push(error)
    }
    try {
      this.controlController?.abort()
      await Promise.allSettled([...this.controls.values()].map((item) => item.pending))
      await this.registry.stopPrograms()
      await this.executionProgress.close()
    } catch (error) {
      Log.tag('ActRuntime').debug('RuntimeSession 已进入异常处理或降级分支')
      failures.push(error)
    }
    // 探测取消可先返回给业务轮；其物理清理仍须在资源和存储关闭前完成。
    await this.pendingObservationProbe
    try {
      await this.view.end(wasRunning ? 'cancelled' : undefined)
    } catch (error) {
      Log.tag('ActRuntime').debug('RuntimeSession 已进入异常处理或降级分支')
      failures.push(error)
    }
    try {
      let offset: Nullable<number> = 0
      while (!isNull(offset)) {
        const page = this.dependencies.kernel.list({ offset })
        for (const module of page.items)
          this.dependencies.kernel.release(this.id, module.binding.moduleId)
        offset = page.nextOffset
      }
    } catch (error) {
      Log.tag('ActRuntime').debug('RuntimeSession 已进入异常处理或降级分支')
      failures.push(error)
    }
    try {
      await this.dependencies.closed?.()
    } catch (error) {
      failures.push(error)
    }
    if (!isEmpty(failures))
      throw AppError.withFields('UNAVAILABLE', '会话关闭失败', { errors: [...failures] })
  }
}

/** 运行时为每个会话创建唯一句柄。 */
