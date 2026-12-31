import type { ActInputFile, AgentJob, AgentStart, AgentSupervisorApi } from '@velaros-ai/agent'
import { createAgentSupervisor } from '@velaros-ai/agent'
import { createContextInvocationJournal, createEvidenceAccess } from '@velaros-ai/context'
import { Log } from '@velaros-ai/core'
import { isFalse, isNull, isUndefined } from '@velaros-ai/core'
import { isEmpty, isString } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import { TimerScope } from '@velaros-ai/core/utils/TimerScope'
import type {
  ModuleDescription,
  ModulePage,
  ModuleQuery,
  OperationContext,
  OperationModuleDefinition,
  OperationRuntimeApi,
  OperationRuntimeCloseOptions,
  PendingInvocation,
} from '@velaros-ai/kernel'
import { createOperationRuntime } from '@velaros-ai/kernel'
import type { ModelDriver } from '@velaros-ai/model'
import { createNodeCodeRunner } from '@velaros-ai/script'

import { EvidenceModuleId } from '../../search/contract/constants.js'
import type { AdvancedSearchApi } from '../../search/impl/AdvancedSearch.js'
import { AdvancedSearch } from '../../search/impl/AdvancedSearch.js'
import { ExecutionsModuleId } from '../../system/contract/constants.js'
import {
  ContextMaterialsModuleId,
  GoalModuleId,
  MaterialsModuleId,
  MemoryModuleId,
  StoreModuleId,
  StoreReadModuleId,
  StoreWriteModuleId,
  SystemPackageSpecifier,
} from '../../system/contract/constants.js'
import type { SessionMemoryAccess } from '../../system/contract/requires.js'
import type { StoreSessionApi } from '../../system/impl/StoreSession.js'
import { StoreSession } from '../../system/impl/StoreSession.js'
import { systemModules } from '../../system/impl/SystemModules.js'
import {
  DefaultWorkflowDepth,
  ModelToolLimits,
  VelarosAgentBudget,
  VelarosAgentRunLimits,
  VelarosRunLimits,
} from '../contract/constants.js'
import type { RuntimeSessionContext, VelarosRuntimeOptions } from '../contract/requires.js'
import type {
  WorkflowBranch,
  WorkflowCustomization,
  WorkflowKind,
  WorkflowProvider,
} from '../types/inventory.js'
import type { ActTracePage, ActTraceQuery } from '../types/trace.js'
import { systemPackage } from '../utils/inventory.js'
import { withPackageEnvironment } from '../utils/package-environment.js'
import { prompt } from '../utils/prompts.generated.js'

import { BudgetedModelDriver } from './BudgetedModelDriver.js'
import { ChildTaskMaterials } from './ChildTaskMaterials.js'
import { AutomaticContext } from './AutomaticContext.js'
import { ContextMaintenance } from './ContextMaintenance.js'
import { EffectScheduler } from './EffectScheduler.js'
import { ModelToolRuntime } from './ModelToolRuntime.js'
import type { RuntimeBootstrapOptions } from './RuntimeBootstrap.js'
import { runtimeBootstrap } from './RuntimeBootstrap.js'
import { RuntimeDiagnostics } from './RuntimeDiagnostics.js'
import type { RuntimeSessionAccess, VelarosSession } from './RuntimeSession.js'
import { RuntimeSession } from './RuntimeSession.js'
import { RuntimeTrace } from './RuntimeTrace.js'
import { SessionExecutionBinding } from './SessionExecutionBinding.js'
import { standardModules } from './StandardModules.js'

/** 一份由共享主干装配好的运行时。 */
export interface VelarosRuntime {
  /** 注册会话工作分支，返回只注销本次注册的函数。每帧按会话读取，分支不授予能力。 */
  registerWorkflow(id: string, provider: WorkflowProvider): () => void
  /** 分页读取主线或持久归属下的支线原始上下文、响应、脚本与回执；不唤醒模型。 */
  trace(rootSessionId: string, input?: ActTraceQuery): Promise<ActTracePage>
  /** 只读根会话当前任务的支线目录，不重建历史追踪正文。 */
  traceBranches(rootSessionId: string): Promise<ActTracePage['branches']>
  /** 宿主访问活动会话，包括子任务的交互回答；不存在时不创建。 */
  getSession(id: string): Optional<VelarosSession>
  /** 打开或恢复持久会话，先原子核对执行、授权与能力绑定；同一实例内相同 id 复用句柄。 */
  openSession(id: string): Promise<VelarosSession>
  /** 查询实际挂载的模块目录。 */
  modules(query?: ModuleQuery): ModulePage
  /** 查看真实契约，脚本声明与校验同源。 */
  describe(moduleId: string): ModuleDescription
  /** 不含输入的在途调用身份与阶段；已请求取消的调用可能仍在真实执行。 */
  pending(): readonly PendingInvocation[]
  /** 有界等待关闭；TIMEOUT 附带 pending/phase，后台真实收束后才释放模块和存储。 */
  close(options?: OperationRuntimeCloseOptions): Promise<void>
}

class ComposedRuntime implements VelarosRuntime {
  private static readonly closeTimeoutMs = 5_000
  private shutdownPhase: 'openings' | 'sessions' | 'modules' | 'resources' | 'storage' | 'closed' =
    'openings'
  private readonly maintenance?: ContextMaintenance
  private readonly taskModels = new Map<string, ModelDriver>()
  private readonly search?: AdvancedSearchApi
  private readonly agents?: AgentSupervisorApi
  private readonly tools: ModelToolRuntime
  private readonly scopes = new Map<
    string,
    {
      kind: 'main' | 'search' | 'agent' | 'context'
      modules?: readonly string[]
    }
  >()
  private readonly kernel: OperationRuntimeApi
  private readonly moduleIds: readonly string[]
  private readonly sessions = new Map<string, RuntimeSession>()
  private readonly workflowProviders = new Map<string, WorkflowProvider>()
  private closing?: Promise<void>
  private readonly effects = new EffectScheduler()
  private readonly diagnostics: RuntimeDiagnostics
  private readonly journal
  private readonly programAccess = new Map<string, RuntimeSessionAccess>()
  private readonly memories = new Map<string, SessionMemoryAccess>()
  private readonly stores = new Map<string, StoreSessionApi>()
  private readonly openings = new Map<string, Promise<VelarosSession>>()
  private readonly lifetime = new AbortController()
  private readonly historyReads = new Set<Promise<unknown>>()

  private readonly binding: SessionExecutionBinding
  private readonly options: RuntimeBootstrapOptions
  public constructor(input: RuntimeBootstrapOptions) {
    this.diagnostics = new RuntimeDiagnostics(input.storage, input.onMetric)
    this.options = {
      ...input,
      storage: this.diagnostics.storage,
      context: {
        sources: [],
        ...input.context,
      },
    }
    const options = this.options
    if (
      options.modules.some(
        (module) =>
          [SystemPackageSpecifier, 'velaros:program', ContextMaterialsModuleId].includes(
            module.binding.moduleId
          ) || systemModules.owns(module.binding.moduleId)
      )
    )
      throw new AppError('VALIDATION', '业务模块占用了系统保留身份')
    if (options.modules.some((module) => module.binding.moduleId === 'velaros:memory'))
      throw new AppError('VALIDATION', '请通过 prepareSession 返回 memory 来装配长期记忆')
    const journal = (this.journal = createContextInvocationJournal(options.storage))
    this.tools = new ModelToolRuntime({
      storage: options.storage,
      policy: options.modelTools,
      view: (id) => {
        const view = this.sessions.get(id)?.view
        if (!view) throw new AppError('UNAVAILABLE', '模型工具预算会话不可用')
        return view
      },
      deadline: (id) => this.programAccess.get(id)?.deadline(),
    })
    if (
      !isFalse(options.context?.maintenance) &&
      (options.model || options.agents || options.context?.maintenance?.model)
    )
      this.maintenance = new ContextMaintenance({
        promptLanguage: options.promptLanguage,
        preview: (id) => {
          const access = this.programAccess.get(id)
          if (!access) throw new AppError('UNAVAILABLE', '父会话不可用')
          return access
        },
        storage: options.storage,
        tools: this.tools,
        options: options.context?.maintenance,
        model: (id) => this.taskModels.get(id),
        dataWorkflow: (id) => this.selectWorkflow(id, 'maintenance'),
        open: async (id, model, tool, profile) => {
          const rootSessionId = this.tools.rootSessionId(id)
          this.scopes.set(id, { kind: 'context' })
          const materials = this.kernel.describe(ContextMaterialsModuleId)
          const session = new RuntimeSession(id, {
            workflowCustomization: this.selectWorkflow(id, 'maintenance'),
            promptLanguage: options.promptLanguage,
            readHistory: (read) => this.readHistory(rootSessionId, read),
            environment: options.environment,
            packages: (modules) => [systemPackage(modules)],
            allowedModules: () => this.allowedModuleIds(id),
            tool: {
              ...tool,
              instructions: prompt(
                options.promptLanguage,
                'runtime.auxiliary.materials-contract',
                materials.declarations
              ),
            },
            memory: { recentRecords: 32, recentShare: 0.4 },
            protocol: {
              ...options.protocol,
              allowed: ['blobs', 'execute', 'done'],
              defaultRetain: 'task',
            },
            journal,
            contextOptions: {
              sources: [],
              limits: { modelCalls: profile.modelCalls, modelTokens: profile.modelTokens },
            },
            kernel: this.kernel,
            runner: options.runner,
            storage: options.storage,
            model: this.tools.model(id, model),
            limits: {
              ...VelarosRunLimits,
              turns: profile.modelCalls,
              timeoutMs: profile.timeoutMs,
              outputTokens: profile.outputTokens,
              projectionChars: profile.projectionChars,
            },
            register: (access) => this.programAccess.set(id, access),
          })
          this.sessions.set(id, session)
          return session
        },
        close: async (id) => {
          try {
            await this.sessions.get(id)?.close()
          } finally {
            this.sessions.delete(id)
            this.programAccess.delete(id)
            this.scopes.delete(id)
          }
        },
      })
    if (options.agents)
      this.agents = createAgentSupervisor({
        deliver: (job, payload) =>
          this.tools.deliver(
            job.parentSessionId,
            job.sessionId,
            'agent',
            payload,
            job.status === 'completed'
              ? 'completed'
              : job.status === 'waiting'
                ? 'partial'
                : 'failed',
            [],
            isUndefined(job.error)
              ? {
                  operation: 'agents.resume',
                  input: { id: job.id, input: '继续完成交付中未完成的事项。' },
                }
              : undefined
          ),
        storage: options.storage,
        concurrency: options.agents.concurrency,
        maxChildren: options.agents.maxChildren,
        open: (job, input, signal) => this.openChild(job, input, signal),
      })
    if (options.search)
      this.search = new AdvancedSearch({
        promptLanguage: options.promptLanguage,
        tools: this.tools,
        storage: options.storage,
        evidence: createEvidenceAccess(options.context?.sources ?? []),
        parentDeadline: (id) => this.programAccess.get(id)?.deadline(),
        options: { ...options.search, profiles: structuredClone(options.search.profiles) },
        view: (id) => {
          const view = this.sessions.get(id)?.view
          if (!view) throw new AppError('UNAVAILABLE', '父任务尚未打开')
          return view
        },
        open: async (id, activation, profile) => {
          const rootSessionId = this.tools.rootSessionId(id)
          this.scopes.set(id, { kind: 'search' })
          const evidence = this.kernel.describe(EvidenceModuleId)
          const session = new RuntimeSession(id, {
            workflowCustomization: this.selectWorkflow(id, 'search'),
            promptLanguage: options.promptLanguage,
            readHistory: (read) => this.readHistory(rootSessionId, read),
            environment: options.environment,
            packages: (modules) => [systemPackage(modules)],
            allowedModules: () => this.allowedModuleIds(id),
            tool: {
              deliveryReady: () => activation.deliveryReady(),
              instructions: prompt(
                options.promptLanguage,
                'runtime.auxiliary.evidence-contract',
                evidence.declarations
              ),
              pressure: () => activation.pressure(),
              deadline: () => activation.deadline(),
              executionDeadline: () => activation.executionDeadline(),
              phase: () => activation.phase(),
              material: (maxChars) => activation.material(maxChars),
              refresh: (signal) => activation.refresh(signal),
              authorizeReference: (ref, signal) => activation.authorizeReference(ref, signal),
            },
            memory: { recentRecords: 64, recentShare: 0.4, ...options.search?.memory },
            protocol: {
              ...options.protocol,
              allowed: ['blobs', 'execute', 'done'],
              defaultRetain: 'task',
            },
            journal: this.journal,
            contextOptions: {
              sources: [],
              policy: options.search?.contextPolicy,
              limits: { modelCalls: profile.modelCalls, modelTokens: profile.modelTokens },
            },
            kernel: this.kernel,
            runner: options.node ? createNodeCodeRunner(options.node) : options.runner,
            storage: options.storage,
            model: this.tools.model(id, activation),
            limits: {
              ...(options.limits ?? VelarosRunLimits),
              turns: profile.modelCalls,
              timeoutMs: profile.timeoutMs,
              outputTokens: profile.outputTokens,
              projectionChars: profile.projectionChars,
            },
            register: (access) => this.programAccess.set(id, access),
          })
          this.sessions.set(id, session)
          return session
        },
        close: async (id) => {
          try {
            await this.sessions.get(id)?.close()
          } finally {
            this.sessions.delete(id)
            this.programAccess.delete(id)
            this.scopes.delete(id)
          }
        },
      })
    this.kernel = createOperationRuntime({
      journal,
      beforeDispatch: async (invocation, descriptor, signal) => {
        if (!this.allows(invocation.sessionId, invocation.binding.moduleId))
          throw new AppError('CAPABILITY_DENIED', '当前会话没有此模块能力')
        await this.options.authorize?.(invocation, descriptor, signal)
        if (
          this.programAccess.get(invocation.sessionId)?.phase() === 'maintenance' &&
          !systemModules.owns(invocation.binding.moduleId)
        )
          throw new AppError('CONTEXT_MAINTENANCE', '上下文维护轮不派发业务能力')
        await this.search?.authorize(invocation, descriptor, signal)
        if (
          invocation.mode === 'observe' ||
          descriptor.effects !== 'write' ||
          (systemModules.owns(invocation.binding.moduleId) &&
            invocation.binding.moduleId !== MemoryModuleId)
        )
          return
        const view = this.sessions.get(invocation.sessionId)?.view
        if (!view) throw new AppError('UNAVAILABLE', '任务视图不可用')
        await view.assertCanWrite(invocation.executionId, signal)
        if (invocation.binding.moduleId === MemoryModuleId)
          this.programAccess.get(this.tools.rootSessionId(invocation.sessionId))?.explicitMemory()
      },
      modules: [
        ...standardModules.create({
          packageEnvironment: this.options.packageEnvironment || undefined,
          agentProfiles: () =>
            Object.entries(options.agents?.profiles ?? {}).map(([name, profile]) => ({
              name,
              description: profile.description ?? '在指定能力范围内完成父任务派发的工作',
              modules: profile.modules.filter(
                (module) => module !== 'velaros:agents' && module !== 'velaros:sessions'
              ),
              turns: profile.limits?.turns ?? VelarosAgentRunLimits.turns,
              timeoutMs: profile.limits?.timeoutMs ?? VelarosAgentRunLimits.timeoutMs,
              modelCalls:
                profile.budget === false
                  ? undefined
                  : (profile.budget?.modelCalls ?? VelarosAgentBudget.modelCalls),
              modelTokens:
                profile.budget === false
                  ? undefined
                  : (profile.budget?.modelTokens ?? VelarosAgentBudget.modelTokens),
            })),
          stores: options.storage.stores
            ? {
                stores: (id) => {
                  const state = this.stores.get(id)
                  if (!state)
                    throw AppError.withFields('STORE_DENIED', '当前会话未获配共享状态', {
                      effect: 'none',
                    })
                  return state
                },
              }
            : undefined,
          longTermMemory: options.prepareSession
            ? {
                scope: (id) => {
                  const memory = this.memories.get(id)
                  if (!memory) throw new AppError('UNAVAILABLE', '当前会话未装配长期记忆')
                  return memory
                },
              }
            : undefined,
          maintenance: this.maintenance,
          agents: this.agents,
          widgets: options.widgets,
          allows: (id, module) => this.allows(id, module),
          search: this.search,
          journal,
          kernel: () => this.kernel,
          programs: (id) => {
            const access = this.programAccess.get(id)
            if (!access) throw new AppError('UNAVAILABLE', '会话尚未打开')
            return access
          },
          executions: (id) => {
            const access = this.programAccess.get(id)
            if (!access) throw new AppError('UNAVAILABLE', '会话尚未打开')
            return access.executions
          },
          programCatalog: (id) => {
            const access = this.programAccess.get(id)
            if (!access) throw new AppError('UNAVAILABLE', '会话尚未打开')
            return access.programCatalog
          },
        }),
        ...options.modules,
      ].map((module) => this.scheduleEffects(module)),
    })
    const bindings = []
    let offset: Nullable<number> = 0
    while (!isNull(offset)) {
      const page = this.kernel.list({ offset })
      bindings.push(...page.items.map((item) => item.binding))
      offset = page.nextOffset
    }
    this.moduleIds = bindings.map((binding) => binding.moduleId)
    this.binding = new SessionExecutionBinding(
      input.storage,
      input.binding,
      bindings.filter(({ moduleId }) => !input.automaticModuleIds.includes(moduleId))
    )
  }

  private allowedModuleIds(id: string): readonly string[] {
    return this.moduleIds.filter((module) => this.allows(id, module))
  }

  public registerWorkflow(id: string, provider: WorkflowProvider): () => void {
    if (this.closing) throw new AppError('CLOSED', '运行时已关闭')
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/u.test(id))
      throw new AppError('VALIDATION', '工作流注册 ID 必须是 1 到 96 个标识字符')
    if (this.workflowProviders.has(id)) throw new AppError('CONFLICT', `工作流已注册：${id}`)
    const registration: WorkflowProvider = (request, signal) => provider(request, signal)
    this.workflowProviders.set(id, registration)
    return () => {
      if (this.workflowProviders.get(id) === registration) this.workflowProviders.delete(id)
    }
  }

  private selectWorkflow(sessionId: string, kind: WorkflowKind): Optional<WorkflowCustomization> {
    const selected = this.options.workflow?.({
      sessionId,
      kind,
      depth: this.options.executionDepth ?? DefaultWorkflowDepth,
      language: this.options.promptLanguage ?? 'en',
    })
    return selected && structuredClone(selected)
  }

  private async workflow(
    sessionId: string,
    signal: AbortSignal,
    requiresMain?: true
  ): Promise<WorkflowBranch[]> {
    const kind = this.scopes.get(sessionId)?.kind
    if (kind !== 'main' && kind !== 'agent') return []
    const language = this.options.promptLanguage ?? 'en'
    const audience = kind === 'main' ? 'main' : 'worker'
    const entries = await Promise.all(
      [...this.workflowProviders].map(async ([id, provider]) => {
        try {
          const branches = await provider(
            { sessionId, language, audience, ...(requiresMain ? { requiresMain } : {}) },
            signal
          )
          signal.throwIfAborted()
          if (new Set(branches.map((branch) => branch.id)).size !== branches.length)
            throw new AppError('CONFLICT', `工作流分支 ID 重复：${id}`)
          return [id, provider, branches] as const
        } catch (error) {
          signal.throwIfAborted()
          Log.tag('ActRuntime').caught(`读取工作流分支失败：${id}`, error)
          return [id, provider, []] as const
        }
      })
    )
    return entries.flatMap(([id, provider, branches]) =>
      this.workflowProviders.get(id) === provider
        ? branches.map((branch) => ({ ...branch, id: `${id}/${branch.id}` }))
        : []
    )
  }

  private allows(id: string, module: string): boolean {
    const scope = this.scopes.get(id)
    if (!scope) return false
    if (this.options.moduleAccess?.(id, module) === false) return false
    if (module === MemoryModuleId)
      return (
        (scope.kind === 'main' || scope.kind === 'agent') &&
        this.memories.has(id) &&
        this.programAccess.get(id)?.phase() !== 'maintenance'
      )
    if (module === MaterialsModuleId) return scope.kind !== 'context'
    if (module === ExecutionsModuleId) return scope.kind !== 'context'
    if (module === GoalModuleId) return scope.kind === 'main'
    if (module === ContextMaterialsModuleId)
      return scope.kind === 'context' && Boolean(this.maintenance?.active(id))
    if (scope.kind === 'context') return false
    if (module === 'velaros:interaction') return scope.kind === 'main' || scope.kind === 'agent'
    if (module === StoreModuleId || module === StoreWriteModuleId || module === StoreReadModuleId) {
      const stores = this.stores.get(id)
      return Boolean(
        stores &&
          module ===
            (stores.mode === 'create'
              ? StoreModuleId
              : stores.mode === 'write'
                ? StoreWriteModuleId
                : StoreReadModuleId)
      )
    }
    if (module === 'velaros:sessions') return scope.kind === 'main'
    if (scope.kind === 'search') return !!this.search?.allows(id, module)
    if (scope.kind !== 'main' && module === 'velaros:agents') return false
    if (
      scope.kind === 'agent' &&
      (this.options.modelTools?.maxDepth ?? ModelToolLimits.maxDepth) < 2 &&
      module === 'velaros:search'
    )
      return false
    if (scope.modules && !scope.modules.includes(module) && !systemModules.owns(module))
      return false
    return module !== 'velaros:evidence'
  }

  private sessionNode(prepared: RuntimeSessionContext['node']): RuntimeSessionContext['node'] {
    if (!prepared) return this.options.node
    const registry = this.options.packageEnvironment
    return registry ? withPackageEnvironment(prepared, registry) : prepared
  }

  /** 每个工作会话独立维护历史，未指定辅助模型时沿用本会话的工作模型。 */
  private automaticHistory(
    id: string,
    model: Optional<ModelDriver>,
    context: VelarosRuntimeOptions['context']
  ) {
    const maintenance = context?.maintenance
    if (maintenance === false) return
    return new AutomaticContext(
      id,
      this.options.storage,
      this.tools,
      maintenance?.automatic ?? { mode: 'apply' },
      maintenance?.model ?? model,
      context,
      this.options.promptLanguage,
      model?.id
    )
  }

  private async openChild(job: AgentJob, input: Optional<AgentStart>, signal: AbortSignal) {
    const profile = this.options.agents?.profiles[job.profile]
    const parent = this.sessions.get(job.parentSessionId)
    if (!profile || !parent) throw new AppError('UNAVAILABLE', '子任务配置或父任务不可用')
    if (this.scopes.get(job.parentSessionId)?.kind !== 'main')
      throw new AppError('PERMISSION', '只有主线可以派发业务子任务')
    const childLimits = {
      ...VelarosAgentRunLimits,
      outputTokens: profile.model.limits.outputTokens,
      ...profile.limits,
    }
    const modules = profile.modules.filter(
      (module) =>
        module !== 'velaros:agents' &&
        module !== 'velaros:sessions' &&
        this.options.moduleAccess?.(job.parentSessionId, module) !== false
    )
    for (const module of modules)
      if (!this.allows(job.parentSessionId, module))
        throw new AppError('VALIDATION', '子任务能力不能超过父任务')
    // 子任务直接继承父任务此刻能用的共享空间与读写范围；父任务能建空间，子任务也能建（归它自己）
    let childStores: Optional<StoreSessionApi>
    const parentStores = this.stores.get(job.parentSessionId)
    if (parentStores) {
      childStores = new StoreSession(job.sessionId, this.options.storage, {
        scope: parentStores.scope,
        create: parentStores.mode === 'create',
        grants: await parentStores.inherit(),
      })
      await childStores.initialize()
    }
    const activity = await this.tools.begin(
      job.sessionId,
      job.parentSessionId,
      'agent',
      childLimits.timeoutMs,
      signal
    )
    const rootSessionId = activity.binding.rootSessionId
    if (childStores) this.stores.set(job.sessionId, childStores)
    this.scopes.set(job.sessionId, { kind: 'agent', modules })
    this.taskModels.set(job.sessionId, profile.model)
    const model = new BudgetedModelDriver({
      model: profile.model,
      parent: activity.budget,
      signal: activity.signal,
    })
    let prepared: Optional<RuntimeSessionContext>
    let materials: Optional<ChildTaskMaterials>
    let session: RuntimeSession
    let parentTask: Optional<Awaited<ReturnType<ChildTaskMaterials['open']>>>
    try {
      prepared = await this.options.prepareSession?.(
        {
          sessionId: job.sessionId,
          parentSessionId: job.parentSessionId,
          profile: job.profile,
          task: input?.task ?? null,
        },
        activity.signal
      )
      activity.signal.throwIfAborted()
      if (prepared?.memory) this.memories.set(job.sessionId, prepared.memory)
      const node = profile.node ? this.sessionNode(prepared?.node) : undefined
      materials = node ? new ChildTaskMaterials(this.options.storage, node.directory) : undefined
      parentTask = await materials?.open(job, activity.signal)
      const contextOptions = {
        ...this.options.context,
        memory: profile.memory ?? this.options.context?.memory,
        limits: {
          ...this.options.context?.limits,
          ...(profile.budget === false
            ? { modelCalls: undefined, modelTokens: undefined }
            : { ...VelarosAgentBudget, ...profile.budget }),
        },
      }
      const nested = (this.options.modelTools?.maxDepth ?? ModelToolLimits.maxDepth) >= 2
      session = new RuntimeSession(job.sessionId, {
        memoryAccess: prepared?.memory,
        automatic: nested
          ? this.automaticHistory(job.sessionId, profile.model, contextOptions)
          : undefined,
        promptLanguage: this.options.promptLanguage,
        readHistory: (read) => this.readHistory(rootSessionId, read),
        audience: 'worker',
        executionDepth: this.options.executionDepth,
        node,
        environment: prepared?.environment ?? this.options.environment,
        parentTask: parentTask?.path,
        instructions: [
          prepared?.instructions ?? profile.instructions,
          parentTask
            ? prompt(this.options.promptLanguage, 'runtime.worker.parent-task')
            : undefined,
        ]
          .filter(Boolean)
          .join('\n'),
        scheduled: () => this.maintenance?.scheduled(job.sessionId) ?? false,
        maintain:
          this.maintenance && nested
            ? (input, signal) => this.maintenance!.maintain(job.sessionId, input, signal)
            : undefined,
        stores: this.stores.get(job.sessionId),
        packages: (modules) => [systemPackage(modules)],
        workflowCustomization: this.selectWorkflow(job.sessionId, 'worker'),
        workflow: (signal, requiresMain) => this.workflow(job.sessionId, signal, requiresMain),
        allowedModules: () => this.allowedModuleIds(job.sessionId),
        agents: this.agents,
        settleModelTools: (executionId) =>
          this.search?.settleExecution(job.sessionId, executionId) ?? Promise.resolve(),
        memory: contextOptions.memory,
        protocol: this.options.protocol,
        journal: this.journal,
        contextOptions,
        kernel: this.kernel,
        runner: this.options.runner,
        storage: this.options.storage,
        model: this.tools.model(job.sessionId, model),
        limits: childLimits,
        register: (access) => this.programAccess.set(job.sessionId, access),
      })
    } catch (error) {
      const settled = await Promise.allSettled([
        model.close(),
        activity.close(),
        materials?.close(),
        prepared?.close?.(),
      ])
      this.programAccess.delete(job.sessionId)
      this.scopes.delete(job.sessionId)
      this.stores.delete(job.sessionId)
      this.taskModels.delete(job.sessionId)
      this.memories.delete(job.sessionId)
      const failures = settled.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : []
      )
      if (!isEmpty(failures))
        throw AppError.withFields('UNAVAILABLE', '子会话建立和清理失败', {
          errors: [error, ...failures],
        })
      throw error
    }
    this.sessions.set(job.sessionId, session)
    const files: ActInputFile[] = []
    try {
      if (parentTask)
        await session.context.append({
          kind: 'audit',
          title: 'shared:parent-task',
          body: JSON.stringify(parentTask.snapshot),
        })
      for (const ref of input?.materials ?? []) {
        if (ref.sessionId !== job.parentSessionId)
          throw new AppError('VALIDATION', '只能分享父任务已经持有的原文')
        const source = (await this.options.storage.load(ref.sessionId))?.records.find(
          (r) => r.ref.id === ref.id
        )
        if (!source) throw new AppError('NOT_FOUND', '共享材料不存在')
        const body = await this.options.storage.get(ref.sessionId, source.objectId)
        if (isNull(body)) throw new AppError('NOT_FOUND', '共享原文缺失')
        signal.throwIfAborted()
        const copied = await session.context.append({
          kind: 'note',
          title: 'shared:material',
          body,
        })
        await session.context.append({
          kind: 'audit',
          title: 'shared:provenance',
          body: JSON.stringify({
            source: ref,
            objectId: source.objectId,
            copy: copied.ref,
            profile: job.profile,
          }),
        })
        files.push({ ref: copied.ref, name: source.title || ref.id, mediaType: 'text/plain' })
      }
    } catch (error) {
      const cleanup = await Promise.allSettled([session.close(), model.close()])
      cleanup.push(...(await Promise.allSettled([materials?.close(), prepared?.close?.()])))
      cleanup.push(...(await Promise.allSettled([activity.close()])))
      this.sessions.delete(job.sessionId)
      this.programAccess.delete(job.sessionId)
      this.scopes.delete(job.sessionId)
      this.stores.delete(job.sessionId)
      this.taskModels.delete(job.sessionId)
      this.memories.delete(job.sessionId)
      const failures = cleanup.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : []
      )
      if (!isEmpty(failures))
        throw AppError.withFields('UNAVAILABLE', '子会话启动失败且清理异常', {
          errors: [error, ...failures],
        })
      throw error
    }
    const onEvent = this.options.agents?.onEvent
    return {
      async *submit(value: Parameters<typeof session.submit>[0], runSignal?: AbortSignal) {
        const submission = isString(value) ? { text: value } : value
        for await (const event of session.submit(
          {
            ...submission,
            text: parentTask?.preview
              ? `${submission.text}\n\n父任务原始输入（用于核对本次分工的要求）：\n${parentTask.preview}`
              : submission.text,
            files: !isEmpty(files) ? files : submission.files,
          },
          AbortSignal.any([activity.signal, ...(runSignal ? [runSignal] : [])]),
          { deadline: activity.binding.deadline }
        )) {
          try {
            onEvent?.(structuredClone(job), structuredClone(event))
          } catch (error) {
            Log.tag('ActRuntime').warn('子任务展示回调失败，执行继续', { error })
          }
          yield event
        }
      },
      answer: (value: Parameters<typeof session.answer>[0]) => session.answer(value),
      steer: (value: Parameters<typeof session.steer>[0]) => session.steer(value),
      cancel: () => session.cancel(),
      close: async () => {
        const results = await Promise.allSettled([session.close(), model.close()])
        results.push(...(await Promise.allSettled([materials?.close(), prepared?.close?.()])))
        this.sessions.delete(job.sessionId)
        this.programAccess.delete(job.sessionId)
        this.scopes.delete(job.sessionId)
        this.stores.delete(job.sessionId)
        this.taskModels.delete(job.sessionId)
        this.memories.delete(job.sessionId)
        const failures = results.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : []
        )
        try {
          await activity.close()
        } catch (error) {
          Log.tag('ActRuntime').debug('ComposedRuntime 已进入异常处理或降级分支')
          failures.push(error)
        }
        if (!isEmpty(failures))
          throw AppError.withFields('UNAVAILABLE', '子会话和父预算清理失败', {
            errors: [...failures],
          })
      },
    }
  }

  private scheduleEffects(module: OperationModuleDefinition): OperationModuleDefinition {
    return {
      ...module,
      operations: Object.fromEntries(
        Object.entries(module.operations).map(([name, operation]) => [
          name,
          // 停止通道不能排在被停止作业持有的副作用锁后；权限、身份和效果回执仍走 Kernel。
          operation.effects === 'none' ||
          (module.binding.moduleId === ExecutionsModuleId && name === 'stop')
            ? operation
            : {
                ...operation,
                run: (input, call) => this.withEffectGate(call, () => operation.run(input, call)),
                observe: operation.observe
                  ? (input: unknown, call: OperationContext) =>
                      this.withEffectGate(call, () => operation.observe!(input, call))
                  : undefined,
              },
        ])
      ),
    }
  }

  private async withEffectGate(
    call: OperationContext,
    run: () => unknown | Promise<unknown>
  ): Promise<unknown> {
    let release = (): void => {}
    const queuedAt = performance.now()
    let started: Optional<number>
    let succeeded = false
    try {
      try {
        call.signal.throwIfAborted()
        release = await this.effects.acquire(
          this.options.effectResources?.(call.invocation),
          call.signal
        )
        call.signal.throwIfAborted()
        started = performance.now()
        this.diagnostics.record({
          phase: 'effect-wait',
          sessionId: call.invocation.sessionId,
          executionId: call.invocation.executionId,
          operation: `${call.invocation.binding.moduleId}.${call.invocation.operation}`,
          durationMs: started - queuedAt,
          succeeded: true,
        })
        if (
          call.invocation.mode !== 'observe' &&
          !systemModules.owns(call.invocation.binding.moduleId)
        ) {
          await this.sessions
            .get(call.invocation.sessionId)!
            .view.assertCanWrite(call.invocation.executionId, call.signal)
        }
        call.signal.throwIfAborted()
      } catch (error) {
        call.recordEffect('none')
        throw error
      }
      const value = await run()
      succeeded = true
      return value
    } finally {
      const ended = performance.now()
      release()
      this.diagnostics.record({
        phase: isUndefined(started) ? 'effect-wait' : 'effect-run',
        sessionId: call.invocation.sessionId,
        executionId: call.invocation.executionId,
        operation: `${call.invocation.binding.moduleId}.${call.invocation.operation}`,
        durationMs: ended - (started ?? queuedAt),
        succeeded,
      })
    }
  }

  public async openSession(id: string): Promise<VelarosSession> {
    const prior = this.openings.get(id)
    if (prior) return prior
    const opening = this.openMain(id)
    this.openings.set(id, opening)
    try {
      return await opening
    } finally {
      if (this.openings.get(id) === opening) this.openings.delete(id)
    }
  }

  private async openMain(id: string): Promise<VelarosSession> {
    if (
      this.closing ||
      !id ||
      id.startsWith('search:') ||
      id.startsWith('agent:') ||
      id.startsWith('context:') ||
      id.startsWith('store-material:')
    )
      throw new AppError('CLOSED', '运行时已关闭或会话身份无效')
    await this.binding.bind(id)
    if (this.closing) throw new AppError('CLOSED', '运行时已关闭')
    await this.kernel.start()
    if (this.closing) throw new AppError('CLOSED', '运行时已关闭')
    let session = this.sessions.get(id)
    if (!session) {
      let prepared: Optional<RuntimeSessionContext>
      try {
        prepared = await this.options.prepareSession?.(
          {
            sessionId: id,
            parentSessionId: null,
            profile: null,
            task: null,
          },
          this.lifetime.signal
        )
        this.lifetime.signal.throwIfAborted()
        const configuration = this.options.stores
          ? this.options.stores(id)
          : this.options.storage.stores
            ? { scope: `session:${id}` }
            : undefined
        if (configuration) {
          if (!this.options.storage.stores)
            throw new AppError('UNAVAILABLE', '当前 ContextStorage 未实现持久 store')
          const stores = new StoreSession(id, this.options.storage, configuration)
          await stores.initialize()
          if (this.closing) throw new AppError('CLOSED', '运行时已关闭')
          this.stores.set(id, stores)
        }
        if (prepared?.memory) this.memories.set(id, prepared.memory)
        this.scopes.set(id, { kind: 'main' })
        this.tools.root(id)
        if (this.options.model) this.taskModels.set(id, this.options.model)
        const maintenance = this.options.context?.maintenance
        const automatic = this.automaticHistory(id, this.options.model, this.options.context)
        const projectMemory = prepared?.memory?.scopes.project
        session = new RuntimeSession(id, {
          memoryAccess: prepared?.memory,
          offerMemories: prepared?.offerMemories,
          automatic,
          reviewWorker:
            this.options.agents?.automatic === false
              ? undefined
              : this.options.agents?.profiles.worker?.model.limits,
          routingModel:
            maintenance === false || maintenance?.routing === false || !this.options.model
              ? undefined
              : async (signal) => {
                  if (!this.tools.canStartHistory) return
                  const source = maintenance?.model ?? this.options.model!
                  const driver =
                    typeof source === 'function' ? await source(signal, 'decision') : source
                  signal.throwIfAborted()
                  return this.tools.model(id, driver, 'background')
                },
          projectMemory:
            projectMemory && 'readConvention' in projectMemory ? projectMemory : undefined,
          promptLanguage: this.options.promptLanguage,
          readHistory: (read) => this.readHistory(id, read),
          node: this.sessionNode(prepared?.node),
          instructions: prepared?.instructions ?? this.options.instructions,
          executionDepth: this.options.executionDepth,
          residentModules: this.options.residentModules,
          environment: prepared?.environment ?? this.options.environment,
          scheduled: () => this.maintenance?.scheduled(id) ?? false,
          maintain:
            this.maintenance &&
            (this.options.model ||
              (this.options.context?.maintenance && this.options.context.maintenance.model))
              ? (input, signal) => this.maintenance!.maintain(id, input, signal)
              : undefined,
          stores: this.stores.get(id),
          packages: (modules) => [systemPackage(modules)],
          workflowCustomization: this.selectWorkflow(id, 'main'),
          workflow: (signal, requiresMain) => this.workflow(id, signal, requiresMain),
          allowedModules: () => this.allowedModuleIds(id),
          agents: this.agents,
          settleModelTools: (executionId) =>
            this.search?.settleExecution(id, executionId) ?? Promise.resolve(),
          protocol: this.options.protocol,
          inputs: this.options.inputs ? () => this.options.inputs!(id) : undefined,
          journal: this.journal,
          contextOptions: this.options.context,
          kernel: this.kernel,
          runner: this.options.runner,
          storage: this.options.storage,
          model: this.options.model ? this.tools.model(id, this.options.model) : undefined,
          limits: this.options.limits ?? VelarosRunLimits,
          renewRuns: true,
          closed: async () => {
            if (this.sessions.get(id) === session) this.releaseMain(id)
            await prepared?.close?.()
          },
          register: (access) => {
            this.programAccess.set(id, access)
          },
        })
        this.sessions.set(id, session)
      } catch (error) {
        this.releaseMain(id)
        const cleanup = await Promise.allSettled([prepared?.close?.()])
        const failures = cleanup.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : []
        )
        if (!isEmpty(failures))
          throw AppError.withFields('UNAVAILABLE', '主会话建立和资源清理失败', {
            errors: [error, ...failures],
          })
        throw error
      }
    }
    return session
  }

  private releaseMain(id: string): void {
    this.sessions.delete(id)
    this.programAccess.delete(id)
    this.scopes.delete(id)
    this.stores.delete(id)
    this.memories.delete(id)
    this.taskModels.delete(id)
    this.tools.releaseRoot(id)
  }

  public async trace(rootSessionId: string, input?: ActTraceQuery): Promise<ActTracePage> {
    const request = { ...input }
    return this.readHistory(rootSessionId, () =>
      new RuntimeTrace(rootSessionId, this.options.storage, this.journal).page(request)
    )
  }

  public async traceBranches(rootSessionId: string): Promise<ActTracePage['branches']> {
    return this.readHistory(rootSessionId, () =>
      new RuntimeTrace(rootSessionId, this.options.storage, this.journal).branches()
    )
  }

  private async readHistory<T>(rootSessionId: string, read: () => Promise<T>): Promise<T> {
    if (this.closing) throw new AppError('CLOSED', '运行时已关闭')
    const pending = Promise.resolve().then(async () => {
      await this.binding.assertControl(rootSessionId)
      return read()
    })
    this.historyReads.add(pending)
    try {
      return await pending
    } finally {
      this.historyReads.delete(pending)
    }
  }

  public getSession(id: string) {
    return this.sessions.get(id)
  }

  public modules(query?: ModuleQuery): ModulePage {
    return this.kernel.list(query)
  }
  public describe(moduleId: string): ModuleDescription {
    return this.kernel.describe(moduleId)
  }

  public pending(): readonly PendingInvocation[] {
    return this.kernel.pending()
  }

  public async close(options: OperationRuntimeCloseOptions = {}): Promise<void> {
    const timeoutMs = options.timeoutMs ?? ComposedRuntime.closeTimeoutMs
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0)
      throw new AppError('VALIDATION', '关闭等待时限必须是非负有限数字')
    this.closing ??= Promise.resolve().then(() => this.shutdown())
    const timers = new TimerScope({ name: 'ComposedRuntime.close' })
    let deadline: Optional<AbortSignal>
    try {
      await timers.withTimeout(timeoutMs, (signal) => {
        deadline = signal
        return this.closing!
      })
    } catch (error) {
      if (deadline?.aborted)
        throw AppError.withFields('TIMEOUT', '运行时尚未完成真实收束，后台继续保留资源', {
          pending: this.pending(),
          phase: this.shutdownPhase,
        })
      throw error
    } finally {
      timers.dispose()
    }
  }

  private async shutdown(): Promise<void> {
    this.lifetime.abort(new AppError('CLOSED', '运行时正在关闭'))
    const failures: unknown[] = []
    // 先向现有会话广播关闭；一个未合作的 opening 或子会话不能延迟其他会话的取消。
    const sessions = Promise.allSettled([
      ...(this.agents ? [this.agents.close()] : []),
      ...[...this.sessions.values()].map((session) => session.close()),
    ])
    await Promise.allSettled([...this.openings.values()])
    this.shutdownPhase = 'sessions'
    for (const result of await sessions)
      if (result.status === 'rejected') failures.push(result.reason)
    await Promise.allSettled([...this.historyReads])
    try {
      this.shutdownPhase = 'modules'
      await this.kernel.drain()
    } catch (error) {
      Log.tag('ActRuntime').debug('ComposedRuntime 已进入异常处理或降级分支')
      failures.push(error)
    }
    this.shutdownPhase = 'resources'
    for (const resource of [...(this.options.resources ?? [])].reverse()) {
      try {
        await resource.close()
      } catch (error) {
        failures.push(error)
      }
    }
    try {
      this.shutdownPhase = 'storage'
      await this.options.storage.close()
    } catch (error) {
      Log.tag('ActRuntime').debug('ComposedRuntime 已进入异常处理或降级分支')
      failures.push(error)
    }
    this.sessions.clear()
    this.programAccess.clear()
    this.memories.clear()
    this.stores.clear()
    this.scopes.clear()
    this.taskModels.clear()
    this.shutdownPhase = 'closed'
    if (!isEmpty(failures))
      throw AppError.withFields('UNAVAILABLE', 'Runtime 关闭失败；已尝试释放全部资源', {
        errors: [...failures],
      })
  }
}

/** 宿主提供模型周边资源，一份实例图统一维护模块、脚本与上下文。 */
export async function createRuntime(options: VelarosRuntimeOptions): Promise<VelarosRuntime> {
  const configured = await runtimeBootstrap.prepare(options)
  return new ComposedRuntime(configured)
}
