import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'

import type { ActContextPolicy, ActRunEvent, ActRunLimits, AgentJob } from '@velaros-ai/agent'
import type { ContextSourcePort, ContextStorage, ContextViewLimits } from '@velaros-ai/context'
import type {
  ModuleBinding,
  OperationContext,
  OperationDefinition,
  OperationDescriptor,
  OperationModuleDefinition,
  OperationSurface,
  PreparedInvocation,
} from '@velaros-ai/kernel'
import type { ModelAdapterConfig, ModelDriver, ModelDriverLimits } from '@velaros-ai/model'
import type { CodeProgramRequest, CodeRunnerApi, NodeCodeRunnerOptions } from '@velaros-ai/script'
import type { WidgetHost } from '@velaros-ai/velaros/act/agents'
import type { VelarosSearchOptions } from '@velaros-ai/velaros/act/search'
import type { StoreConfiguration } from '@velaros-ai/velaros/act/system'
import type { LocalShellHostOptions, ShellHostPort } from '@velaros-ai/velaros/execution'
import type { MemoryScopeApi } from '@velaros-ai/velaros/memory'

import type { McpClientConnectionApi } from '../impl/McpClientConnection.js'
import type { VelarosSession } from '../impl/RuntimeSession.js'
import type { WorkflowDepth, WorkflowHook } from '../types/inventory.js'
import type { McpToolDescriptor, McpTransportKind } from '../types/mcp.js'
import type { TaskModelPrice, TaskModelReceipt } from '../types/trace.js'
import type { ContextMemoryPolicy } from '../types/memory.js'
import type { ModelToolPolicy } from '../types/model-tools.js'
import type { ContextMaintenanceProfile } from '../types/model-tools.js'
import type { ScriptProtocolOptions } from '../types/runtime.js'
import type { RuntimeMetric } from '../types/trace.js'

/** 从领域方法的最后一个参数推导宿主上下文，使装配参数在编译期受原接口约束。 */
export type CapabilityContext<T extends object> = {
  [K in keyof T]: T[K] extends (...args: infer P) => unknown
    ? P extends [...infer _Args, infer C]
      ? C
      : never
    : never
}[keyof T]

/** 将已有领域操作接到统一 Kernel；模型合同由同一份领域接口生成。 */
export interface CapabilityModuleOptions<T extends object> {
  /** 领域随包发布的声明、schema、效果及示例。 */
  readonly surface: OperationSurface
  /** 已有领域操作实例，方法不重新实现。 */
  readonly implementation: T
  /** 宿主选择的稳定资源身份。 */
  readonly instanceId: string
  /** 资源重新绑定后的代际，默认 1。 */
  readonly generation?: number
  /** 发现卡片摘要，默认模块身份。 */
  readonly summary?: string
  /** 给每次真实调用注入领域上下文，可使用回执记录口。 */
  context(operation: OperationContext): CapabilityContext<T> | Promise<CapabilityContext<T>>
  /** 领域提供可验证的只读核对能力；省略时未知效果保持未决。 */
  readonly reconcile?: Readonly<Partial<Record<keyof T, OperationDefinition['reconcile']>>>
  /** 某些能力在观察模式下的受限实现，例如使用受限进程的命令执行。 */
  readonly observation?: Readonly<Partial<Record<keyof T, OperationDefinition['run']>>>
  /**
   * 认出发生在任何写入之前的失败（入参不对、版本冲突、没有授权），回执记成没有效果。带 `effect: 'none'` 或
   * `executionOutcome: 'not-applied'` 标记的错误不用在这里认，公共入口已经认了；两样都不认的写操作失败是效果未知。
   */
  withoutEffect?(error: unknown): boolean
  /** 挂载资源的激活。 */
  activate?(): void | Promise<void>
  /** 挂载资源的释放。 */
  dispose?(): void | Promise<void>
}

/** 宿主只选择实例资源，公共机制由 Velaros 统一装配。 */
/** 任务事实与只读证据源的配置，宿主装配领域只读源。 */
export interface VelarosContextOptions {
  /** 当前会话的本地计量目录，合并交付后记忆回执。 */
  readonly ledgerDirectory?: string
  /** 宿主提供多图总览；未挂载时按原有预览预算分批交付。 */
  readonly imageOverview?: {
    /** 按序读取预览，合成编号 JPEG 的 base64；无法合成返回 null。 */
    render(
      count: number,
      read: (index: number) => Promise<string>,
      signal: AbortSignal
    ): Promise<string | null>
  }
  /** 领域拥有的纯快照目录；逐轮真实捕获，只复用相同完整值的固定派生。宿主显式装配。 */
  readonly snapshots?: readonly SnapshotObservationProvider[]
  /** 仅对宿主预登记、完整覆盖依赖的观察启用可靠代次复用；省略时每个业务轮实际采集。 */
  readonly observation?: ObservationReuseOptions
  /** 独立整理工具；默认复用业务模型驱动，false 时仅使用确定性引用降级。 */
  readonly maintenance?: false | ContextMaintenanceOptions
  /** 五分区工作内存的正文配额和近期记录窗口。 */
  readonly memory?: ContextMemoryPolicy
  /** 主运行时视图的预警与恢复配置。 */
  readonly policy?: ActContextPolicy
  /** 各领域负责实际读取与空间边界。 */
  readonly sources?: readonly ContextSourcePort[]
  /** 共享任务预算与证据上限。 */
  readonly limits?: Partial<ContextViewLimits>
}

/** 领域只登记固定纯计划及捕获操作；实际读取仍由授权 Kernel 派发。 */
export interface SnapshotObservationProvider {
  /** 领域目录的稳定提供者名称。 */
  readonly id: string
  /** 真实捕获所属的授权 Kernel 模块。 */
  readonly moduleId: string
  /** 领域固定的完整捕获操作。 */
  readonly operation: string
  /** 纯计划与派生代码的内容代次。 */
  readonly revision: string
  /** 当前提供者公开的固定计划名；输入从对应领域操作的生成合同发现。 */
  readonly plans: readonly string[]
  /** 领域保证只依赖 {plan,capture} 当前值的固定确定性纯程序；不能通过计划注入源码，派生不能调用 Kernel。 */
  readonly source: string
  /** 完整核对领域输入，返回可持久化的计划参数。 */
  prepare(plan: string, input: unknown): unknown
}

/** 程序目录归档共用正式检查器与当前授权挂载，不运行程序。 */
export interface ProgramCatalogValidator {
  /** 使用当前声明检查源码，并返回实际可达 import 的授权挂载。 */
  validate(program: CodeProgramRequest, signal: AbortSignal): Promise<readonly ModuleBinding[]>
  /** 当前授权与发布时挂载完全一致可沿用已通过的语法/import 事实；变化则重新检查正文。 */
  unchanged(dependencies: readonly ModuleBinding[], signal: AbortSignal): Promise<boolean>
}

/** 观察复用只决定是否采集，不授予读取、写入或完成权限。 */
export interface ObservationReusePort {
  /** 明确覆盖已登记程序的原生文件、网络、进程与环境依赖；省略时 Node 每轮重新采集。 */
  readonly coversNativeIO?: boolean
  /**
   * 仅给预登记并核对全部有效依赖的指纹返回 versioned；其他程序返回 unknown。
   * providerId 绑定提供者本次生命周期，token 是可识别 ABA 变化的可靠代次。
   * 方法只读且必须响应取消；失败或超时转为真实采集，迟到结果不建立基线。
   */
  probe(
    input: {
      readonly sessionId: string
      readonly sourceHash: string
      readonly inputHash: string
      readonly scopeFingerprint: string
    },
    signal: AbortSignal
  ): Promise<
    | { readonly kind: 'versioned'; readonly providerId: string; readonly token: string }
    | { readonly kind: 'unknown'; readonly reason: string }
  >
}

/** 宿主保证覆盖权限、可见范围、模块绑定及观察的全部数据依赖。 */
export interface ObservationReuseOptions {
  /** 宿主已核查完整程序覆盖范围的可靠版本端口。 */
  readonly reuse: ObservationReusePort
  /**
   * 返回权限与可见范围的可靠代次；未知返回 undefined。Runtime 再绑定当前任务、
   * 授权重置水位、允许模块及实例代际。范围变更必须推进，不能用路径或静态角色名代替。
   */
  scope(sessionId: string, signal: AbortSignal): Promise<Optional<string>>
  /** 单次范围与代次联合探测上限，缺省 250ms，最大 30000ms。 */
  readonly probeTimeoutMs?: number
  /** 最长复用年龄；省略时仅依赖可靠代次，年龄不证明内容未变化。 */
  readonly maxAgeMs?: number
}

/** 上下文模型工具的宿主配置，任务数据仍来自已有存储。 */
export interface ContextMaintenanceOptions {
  /** 主会话自然语言选路。默认有条件开启，最多等 1800ms，可缩短至 1ms 或关闭。 */
  readonly routing?:
    | false
    | {
        readonly timeoutMs?: number
        /** 默认按同会话近期付费选路效果退避。关闭学习仍保留预算、超时和故障冷却。 */
        readonly adaptive?: boolean
      }
  /** 主会话默认后台整理并在封段时采用。shadow 只记录候选。 */
  readonly automatic?: {
    /** serial 仅在主线封段时同步生成并采用，apply 后台准备，shadow 只留审计。 */
    readonly mode: 'shadow' | 'apply' | 'serial'
    /** 实验策略。仅在热前缀有足够余量且只余最后一步时允许延后一轮，默认只观测。 */
    readonly deferFinalStep?: boolean
    /** 预计剩余工作轮数达到此值时预整理，默认 6。 */
    readonly prepareRunwayTurns?: number
    /** 两次准备之间至少接纳的业务轮数，默认 4。 */
    readonly minIntervalTurns?: number
    /** 每次作业模型调用上限，1 或 2，默认 2。 */
    readonly maxCallsPerJob?: number
    /** 每次作业的输入输出总 token 上限，串行默认 64000，后台默认 24000。 */
    readonly maxTokensPerJob?: number
    /** 后台作业的总毫秒上限，默认 20000。串行整理不启动独立超时，随父任务取消。 */
    readonly timeoutMs?: number
  }
  /** 主辅模型配置的稳定摘要，用来区分候选和耗时样本。按需解析时省略将不跨实例恢复。 */
  readonly routeKey?: string
  /** 整理模型默认跟随本轮主模型。短分类标明 decision，以便独立控制思考开销。 */
  readonly model?:
    | ModelDriver
    | ((signal: AbortSignal, purpose?: 'decision') => Promise<ModelDriver>)
  /** 宿主显式操作使用的协议。原生工具模型默认用 data，只接收 list/read/submit 数据，不启动脚本进程；script 保留已有受限 ScriptAct 路径。 */
  readonly execution?: 'data' | 'script'
  /** 宿主显式整理的资源档位，后台作业使用 automatic 的限额。 */
  readonly profile?: Partial<ContextMaintenanceProfile>
}

/** 正式 Runtime 的单一装配入口。 */
export interface VelarosRuntimeOptions {
  /** 平台内建的模型提示词语言，缺省为英文。 */
  readonly promptLanguage?: 'en' | 'zh'

  /** 在主会话或业务子会话打开前装配独立上下文；返回资源由对应会话持有。 */
  prepareSession?(
    request: RuntimeSessionContextRequest,
    signal: AbortSignal
  ): Promise<RuntimeSessionContext>
  /** 主会话和业务子任务的工作树深度，省略为 high，独立于供应商推理参数回退。 */
  readonly executionDepth?: WorkflowDepth
  /** 选择各类会话的工作流指引，不改变能力授权和执行合同。 */
  readonly workflow?: WorkflowHook
  /** 宿主可信的主会话产品指令；追加到运行协议说明，参与真实请求预算，不传给专项模型工具。 */
  readonly instructions?: string
  /**
   * 常驻合同：{module} 提供完整声明；{module, exports} 选择导出及其依赖类型，
   * 均由正式声明生成，模型可直接 import 使用。示例经 modules.describe 按需读取，
   * template: true 显式常驻整模块示例；同模块的重复配置合并，任一项显式启用即附带一次。
   * 仅限主会话已授权模块。
   * 随会话配置固定，全部计入模型请求预算；选择任务常用的操作以减少发现往返。
   */
  readonly residentModules?: ReadonlyArray<{
    readonly module: string
    readonly exports?: readonly string[]
    readonly template?: boolean
  }>
  /**
   * 宿主环境条目，每帧放进尾部的 runtime.environment。os 和 arch 缺省取运行时宿主。
   * 时钟和已知的 Node 工作目录由运行时填写；宿主读取失败时仍提供这些默认项。
   */
  readonly environment?: () => Readonly<Record<string, string>>
  /** 恢复时固定的执行身份和授权范围；由宿主从已授权资源派生，不能取模型输入。 */
  readonly binding: RuntimeSessionBinding
  /** 成功创建后移交的资源；等待会话及能力完全收束后关闭，初始化失败仍归调用者。 */
  readonly resources?: readonly RuntimeResource[]
  /** 固定主会话存储边界、创建权限和已授予空间；返回 undefined 关闭。 */
  stores?(sessionId: string): Optional<StoreConfiguration>
  /** 主线、搜索和业务支线共享的树形调度上限。 */
  readonly modelTools?: ModelToolPolicy
  /** 同一 Act 工厂上的通用子任务；仅显式配置时挂载。 */
  readonly agents?: VelarosAgentsOptions
  /** 宿主能在对话里显示小部件时给：模型用 velaros:widget 的 show 交来 HTML 或 SVG，宿主负责显示；不给就不挂这个模块。 */
  readonly widgets?: WidgetHost
  /** 每次派发前的宿主权限检查，拒绝时尚未执行。 */
  authorize?(
    invocation: PreparedInvocation,
    descriptor: OperationDescriptor,
    signal: AbortSignal
  ): Promise<void>
  /** 宿主证明写操作完整的冲突资源集合，使用规范化身份覆盖读写依赖及别名；省略返回值时与全部写操作互斥。仅优化实例内调度，不授予权限或跨进程锁。 */
  effectResources?(invocation: PreparedInvocation): readonly string[] | undefined
  /** 接收无正文的阶段计量；回调应快速返回，异常与异步拒绝不改变业务结果。宿主决定保留和聚合，不向模型授予能力。 */
  onMetric?(metric: RuntimeMetric): void | Promise<void>
  /** 覆盖高级检索的模型和预算；有主模型和证据来源时使用缺省配置。 */
  readonly search?: VelarosSearchOptions
  /** 本运行时固定的文本协议配置，与主循环共用同一解析器。 */
  readonly protocol?: ScriptProtocolOptions
  /** 每帧按会话读取宿主参数；解析器立即冻结数据快照。 */
  inputs?(sessionId: string): Readonly<Record<string, unknown>>
  /** 任务事实与领域适配器；省略时使用用户目标、脚本观察和执行材料。 */
  readonly context?: VelarosContextOptions
  /** 数据库无关的 ContextStorage；由宿主显式建立。创建成功后 Runtime 持有并关闭此连接，多个实例使用各自的连接或池租约；初始化失败时注入连接仍由调用方持有。 */
  readonly storage: ContextStorage
  /** 显式注入隔离执行器。 */
  readonly runner?: CodeRunnerApi
  /** Node 执行环境；内部观察和维护复用该环境的只读进程口。 */
  readonly node?: RuntimeNodeOptions
  /** 覆盖持久 npm 环境；标准 Node 提供 npm 时在运行状态目录下建立。 */
  readonly packageEnvironment?: EnvironmentRegistryApi
  /** 宿主挂载的领域模块；标准模块由运行时提供。 */
  readonly modules?: readonly OperationModuleDefinition[]
  /** 宿主对已挂载模块的会话可见性；发现与派发使用同一检查，不会扩大实际装配。 */
  moduleAccess?(sessionId: string, moduleId: string): boolean
  /** 使用共享驱动接入模型；纯脚本宿主可以不给。 */
  readonly model?: ModelDriver
  /** 覆盖明确的回合和上下文预算。 */
  readonly limits?: Partial<ActRunLimits>
}

/**
 * 标准代码进程与可选的同策略 npm 进程入口。
 * Runtime 也会在模型请求前短暂调用 acquireRuntime 读取环境索引，读取完成即释放；此调用不代表启动了代码进程。
 */
export interface RuntimeNodeOptions extends NodeCodeRunnerOptions {
  /** 与 Node 共用宿主策略的 npm 客户端；由 createNodeExecutionEnvironment 提供。 */
  readonly npm?: NpmClientApi
}

/** 通过 execution 宿主启动标准 Node 业务进程。 */
export interface NodeExecutionEnvironmentOptions {
  /** 随宿主分发的 npm-cli.js；省略时按 Node 安装与 PATH 发现。 */
  readonly npmCli?: string
  /** npm 私有缓存；省略时使用 directory/npm-cache。 */
  readonly npmCacheDirectory?: string
  /** 标准进程的绝对工作目录。 */
  readonly cwd: string
  /** 执行日志与能力目录的宿主存储位置。 */
  readonly directory: string
  /** 默认 npm 环境的绝对根目录；发行宿主提供可由独立 Node 读取的实际文件。 */
  readonly packageDirectory?: string
  /** 会话固定的标准依赖与 Skill 发现目录。 */
  readonly runtime?: NodeCodeRunnerOptions['runtime']
  /** 宿主注册的会话脚本及预加载策略。 */
  readonly scripts?: NodeCodeRunnerOptions['scripts']
  /** 与项目隔离的持久会话脚本目录。 */
  readonly scriptWorkspace?: NodeCodeRunnerOptions['scriptWorkspace']
  /** 沿用当前工作区授权与约束的命令宿主。 */
  readonly host: ShellHostPort
  /** 真实 Node 可执行文件；Electron 宿主提供随产品分发的独立 Node 路径。 */
  readonly executable?: string
  /** 绝对路径（可指向虚拟环境），false 禁用。省略时只查宿主 PATH。 */
  readonly pythonExecutable?: string | false
  /** 以语言名覆盖或扩展文件型解释器。可执行文件须为绝对路径，固定参数后追加源码文件。false 关闭扩展及 pipe。 */
  readonly interpreters?:
    | false
    | Readonly<
        Record<
          string,
          | false
          | {
              readonly executable: string
              readonly args?: readonly string[]
              readonly extension?: string
              /** 使用 source -o binary 编译并在成功后执行。 */
              readonly compile?: boolean
            }
        >
      >
  /** 本次原生进程的宿主环境覆盖。 */
  readonly environment?: Readonly<Record<string, string | undefined>>
  /** 在启动前审批本次源码，拒绝时不派发。 */
  readonly authorize?: NodeCodeRunnerOptions['authorize']
  /** 宿主脚本卡使用本次执行身份显示实时输出。 */
  readonly output?: (output: NodeExecutionOutput) => void
}

/** Node 执行时交给宿主界面的一段输出。 */
export interface NodeExecutionOutput {
  /** 调用所属会话。 */
  readonly sessionId: string
  /** 调用所在的那段执行，与回合追踪里的 `executionId` 相同。 */
  readonly executionId: string
  /** 这次调用，与回合追踪里调用的 `id` 相同。 */
  readonly invocationId: string
  /** 新吐出的一段，stdout、stderr 按到达顺序。 */
  readonly text: string
  /** 不支持流区分的旧宿主可以省略。 */
  readonly stream?: 'stdout' | 'stderr' | 'combined'
}

/** 宿主持有 OAuth 凭据与交互。 */
export interface McpAuthorizationProvider extends OAuthClientProvider {
  /** 等待用户打开的授权地址。 */
  readonly authorizationUrl?: LooseOptional<URL>
}

/** host 无关的 MCP 连接规格；enabled/autoApprove/retry 等宿主策略不在此层。 */
export interface McpConnectionSpec {
  /** 缺省保持历史行为：stdio。auto 按 Streamable HTTP -> SSE 回退。 */
  transport?: McpTransportKind
  /** 本地服务器可执行文件。 */
  command: string
  /** 本地服务器参数。 */
  args: readonly string[]
  /** 宿主允许传给子进程的环境。 */
  env: Readonly<Record<string, string>>
  /** 本地工作目录。 */
  cwd: Nullable<string>
  /** 远程服务器地址。 */
  url?: LooseOptional<string>
  /** 宿主提供的 HTTP 请求头。 */
  headers?: Readonly<Record<string, string>>
  /** 宿主持有的 OAuth 提供方。 */
  authProvider?: McpAuthorizationProvider
  /** 对端可见的客户端身份。 */
  client?: {
    /** 客户端名称。 */
    readonly name: string
    /** 客户端版本。 */
    readonly version: string
  }
}

/** MCP 连接的宿主生命周期配置。 */
export interface McpConnectionOptions {
  /** 建立连接超时。 */
  readonly connectTimeoutMs?: number
  /** 单次请求超时。 */
  readonly callTimeoutMs?: number
  /** 对端关闭时通知宿主撤回代际。 */
  onClose?(): void
}

/**
 * 子任务配置由宿主命名，模型不选时用第一个。子任务能用配置里的模块（不能超过父任务），
 * 写入与共享空间跟父任务一样，不用另外授权。
 */
export interface AgentProfile {
  /** 宿主给该类子任务的通用指令；与派发任务分开，不自动继承主任务的角色或执行模式。 */
  readonly instructions?: string
  /** 显式继承父任务的标准 Node 操作系统范围；能力目录仍受 modules 白名单约束。 */
  readonly node?: boolean
  /** 给主模型选择配置时看的任务用途。 */
  readonly description?: string
  /** 子任务模型总额度；仍受全部祖先的剩余总额约束。 */
  readonly budget?: false | Partial<Pick<ContextViewLimits, 'modelCalls' | 'modelTokens'>>
  /** 真实模型驱动，使用同一编译和计费路径。 */
  readonly model: ModelDriver
  /** 精确模块白名单，续跑时重新检查。 */
  readonly modules: readonly string[]
  /** 子任务的分区配额和近期窗口。 */
  readonly memory?: ContextMemoryPolicy
  /** 单次运行上限。 */
  readonly limits?: Partial<ActRunLimits>
}

/** 会话装配的真实身份；主会话没有父会话、子任务档案或派发正文。 */
export interface RuntimeSessionContextRequest {
  /** 本次打开的执行会话。 */
  readonly sessionId: string
  /** 派发者会话，主会话为 null。 */
  readonly parentSessionId: Nullable<string>
  /** 业务子任务选择的宿主档案，主会话为 null。 */
  readonly profile: Nullable<string>
  /** 当前派发正文；主会话目标由宿主自己的输入流程提供。 */
  readonly task: Nullable<string>
}

/** 宿主为单个执行会话装配的上下文与资源；业务身份由宿主自行解析。 */
export interface RuntimeSessionContext {
  /** 替换当前会话的默认说明，不影响其他执行会话。 */
  readonly instructions?: string
  /** 当前会话的独立 Node 工作环境。 */
  readonly node?: RuntimeNodeOptions
  /** 当前会话每帧的资源环境信息，替换宿主默认回调。 */
  readonly environment?: () => Readonly<Record<string, string>>
  /** 业务宿主为当前会话授权的长期记忆，可以用于主会话或已核验人员的子会话。 */
  readonly memory?: SessionMemoryAccess
  /** 主会话已有前置判断时接收惰性候选加载器。返回 false 表示本轮不做前置判断。 */
  readonly offerMemories?: (
    load: (signal: AbortSignal) => Promise<{
      /** 按序编号的本地短记忆，绝不提供存储键。 */
      items: readonly { scope: string; text: string }[]
      /** 本次任务的记忆摘要及其在本次请求中实际展示的来源下标。 */
      select(indices: readonly number[], summary: string): void
    }>
  ) => boolean
  /** 会话关闭或建立失败后释放本次返回的资源。 */
  close?(): Promise<void>
}

/** 子任务调度的宿主配置。 */
export interface VelarosAgentsOptions {
  /** 自动分工仅使用已配置的 worker 做独立只读核查。关闭后仍可由主线显式调用 start。 */
  readonly automatic?: false
  /** 子任务有序实时事件，只用于宿主展示；回调异常记录日志，不改变执行或持久事实。 */
  onEvent?(job: Readonly<AgentJob>, event: ActRunEvent): void
  /** 可选配置及其能力范围。 */
  readonly profiles: Readonly<Record<string, AgentProfile>>
  /** 同时活动的业务子任务数；模型请求另受 modelTools.concurrency 约束。 */
  readonly concurrency: number
  /** 一个父任务生命周期内的子会话上限。 */
  readonly maxChildren: number
}

/** MCP 协议与 Kernel 能力的装配配置。 */
export interface McpModuleOptions {
  /** 模块绑定身份及代际。 */
  readonly binding: ModuleBinding
  /** 持有实际连接的宿主对象。 */
  readonly connection: McpClientConnectionApi
  /** 已列举的固定 schema 快照，目录变化时宿主换代。 */
  readonly tools: readonly McpToolDescriptor[]
  /** 宿主审核确认只读的工具，不能只相信远端 annotation。 */
  readonly readOnly?: readonly string[]
  /** 写入前的人工或宿主政策授权；未提供时默认拒绝写入。 */
  authorize?(call: OperationContext, tool: McpToolDescriptor): Promise<void>
}

/** 声明式 Provider 配置；凭据只用于建立驱动，不进入模型材料和追踪。 */
export interface RuntimeModelConfiguration
  extends Pick<ModelAdapterConfig, 'provider' | 'apiKey' | 'baseURL' | 'reasoningLevel'> {
  /** 供应商接受的模型标识。 */
  readonly model: string
  /** 当前宿主采用的运行窗口预算，可按供应商实际容量覆盖。 */
  readonly limits?: Partial<ModelDriverLimits>
}

/** 有序事件交付的宿主端口；persist 必须按调用顺序分配持久身份并在真正写入后完成。 */
export interface EventDeliveryOptions<Value, Receipt> {
  /** 持久保存冻结的事件并返回交付回执；可并发等待以合批写入，失败应拒绝。 */
  persist(value: Value): Promise<Receipt>
  /** 将已持久化回执交给传输层；严格按 append 顺序调用，拒绝会封闭后续交付。 */
  deliver(receipt: Receipt): void | Promise<void>
}
import type { EnvironmentRegistryApi, SessionMemoryAccess } from '@velaros-ai/velaros/act/system'
import type { NpmClientApi } from '@velaros-ai/velaros/execution'

/**
 * 宿主按一次用户提交授权项目记忆。仅完成后提取，绝不把会话句柄转交给后台。
 */
export interface MemoryConsolidationOptions {
  /** 与宿主会话相同的本地计量目录，交付后不依赖会话句柄。 */
  readonly ledgerDirectory?: string
  /** 供宿主接收已派发的记忆请求计量。 */
  readonly onReceipt?: (receipt: TaskModelReceipt) => void
  /** 原始提交的身份与未拼接附件的文本。 */
  readonly input: {
    /** 客户端分配的提交身份。 */
    readonly id: string
    /** 原始用户消息。 */
    readonly text: string
  }
  /** 开始本轮提交时取得的项目代次。 */
  readonly admission: symbol
  /** 本轮 submit 已接纳的用户原文引用。 */
  readonly submittedRef: string
  /** 关闭句柄前核对原始输入及任务状态。 */
  readonly session: Pick<VelarosSession, 'id' | 'completedTask' | 'readTaskMaterial'>
  /** 已授权的本地项目、个人或成员记忆端口。 */
  readonly memory: MemoryScopeApi
  /** 普通用户会话另有唯一授权项目时，复盘也可选择这个项目。 */
  readonly projectMemory?: MemoryScopeApi
  /** 宿主使用共享复盘端口。仅独立调用方可另行提供分类驱动。 */
  readonly reflection?: SessionBriefOptions['reflection']
  /** 独立分类驱动，传入共享复盘端口时不会调用。 */
  readonly model?: ModelDriver | ((signal: AbortSignal) => Promise<ModelDriver>)
  /** 宿主每次在派发、写入前检查原授权、主体和设置。 */
  readonly authorized: (scope?: 'user' | 'person' | 'project') => boolean
  /** 仅提取，不持久化。 */
  readonly shadow?: boolean
  /** 本次提示语言。 */
  readonly promptLanguage?: 'en' | 'zh'
}

/** 与产品导航无关的会话执行边界；模块实例及代际另由真实装配派生。 */
export interface RuntimeSessionBinding {
  /** 已解析的执行主体、环境或远端节点身份；改变主体必须创建新会话。 */
  readonly executionIdentity: string
  /** 已核验的授权范围及策略代际；不能用展示路径代替权限证明。 */
  readonly authorizationScope: string
}

/** 移交给 Runtime 的单一生命周期资源。 */
export interface RuntimeResource {
  /** 仅在执行及能力完全收束后调用；允许幂等关闭。 */
  close(): void | Promise<void>
}

/** 仅操作已有会话的笔记、目标与只读追踪；成功后由控制 lease 持有本次存储连接。 */
export interface SessionControlOptions {
  /** 授权会话的本地记忆计量目录。 */
  readonly ledgerDirectory?: string
  /** 已经通过产品权限检查的主会话身份。 */
  readonly sessionId: string
  /** 独立连接或池租约，不能让关闭控制 lease 影响仍在执行的 Runtime。 */
  readonly storage: ContextStorage
  /** 与原始 Runtime 相同的已解析身份和授权范围。 */
  readonly binding: RuntimeSessionBinding
}

/** Node 执行身份的无执行资源解析；结果可用于已有会话的控制 lease。 */
export interface NodeRuntimeBindingOptions {
  /** 与原 Node 装配相同的真实执行目录。 */
  readonly cwd: string
  /** 宿主核验的不透明主体和授权范围。 */
  readonly binding: RuntimeSessionBinding
  /** 与原装配相同的 Node 可执行文件；省略时按标准发现。 */
  readonly executable?: string
  /** 宿主维护并核验的逻辑运行时身份。只在同一受信执行环境迁移路径时复用。 */
  readonly executableIdentity?: string
  /** 自持本机 Host 的原策略；借用外部 Host 时由 binding.authorizationScope 表达其策略。 */
  readonly processConfinement?: LocalShellHostOptions['processConfinement']
}

/** 普通 Node 环境装配；不根据路径或模型推导领域能力。 */
export interface NodeRuntimeOptions
  extends Omit<VelarosRuntimeOptions, 'storage' | 'runner' | 'node' | 'model'> {
  /** 真实 Node 进程的绝对工作目录，不代表产品项目。 */
  readonly cwd: string
  /** 运行事实和进程档案的绝对目录，必须位于执行目录之外。 */
  readonly stateDirectory: string
  /** 显式持有的本机或远端执行口；生命周期仍归产品。 */
  readonly host?: ShellHostPort
  /** 由此装配器持有的本机 Host 配置；与 host 互斥，必须明确 processConfinement。 */
  readonly localHost?: Omit<LocalShellHostOptions, 'cwd'>
  /** 覆盖默认 SQLite；成功创建后由 Runtime 关闭，失败仍归调用方。 */
  readonly storage?: ContextStorage
  /** Node 可执行文件、依赖环境和审批；不能改变 cwd、日志目录或另造 Host。 */
  readonly execution?: Omit<NodeExecutionEnvironmentOptions, 'cwd' | 'directory' | 'host'>
  /** 宿主维护并核验的逻辑运行时身份，与独立解析入口的语义相同。 */
  readonly executableIdentity?: string
  /** 已解析模型或明确的 Provider 配置。 */
  readonly model?: ModelDriver | RuntimeModelConfiguration
}

/** 宿主按调用的实际归属提供同币种单价；未给出时不推断总价。 */
export interface TaskLedgerOptions {
  /** 仅在显式审计时重算主会话的推荐、查阅与调用统计。 */
  readonly toolUsage?: boolean
  /** 只在宿主有可靠定价时提供。 */
  readonly price?: (receipt: TaskModelReceipt) => Optional<TaskModelPrice>
  /** 长任务离线审计可主动取消。 */
  readonly signal?: AbortSignal
}

/** 每次接纳的工作简报绑定。驱动由宿主按辅助模型设置解析，不继承主模型会话或工具。 */
export interface SessionBriefOptions {
  /** 每次实际派发只发送一次用量，记忆写入成功另记事件。 */
  onReflection?: (
    event:
      | Pick<TaskModelReceipt, 'usage' | 'adopted' | 'durationMs' | 'suggestions'>
      | 'memorySaved'
  ) => void
  /** 授权通过的候选端口，仅限最终提交。端口与原始草稿都不写入简报。 */
  reflection?: {
    /** 已交付的回合可以独立完成卡片，后续输入只接管最新简报和建议。 */
    independent?: boolean
    /** 宿主保存完成的回执。只在后台等待，失败不应用任何候选。 */
    ready?: Promise<boolean>
    /** 由记忆队列在任务身份和来源核验后装配。 */
    memory?: {
      /** 复盘复用 request，只传授权类别。指定候选标签的调用方保留原协议。 */
      candidate:
        | { readonly scopes: readonly string[] }
        | {
            /** 用户输入中核验过的原句。 */
            statement: string
            /** 个人、成员或项目的类别，不传归属键。 */
            scope: string
            /** 由本地提供的合法主题。 */
            labels: readonly string[]
          }
      /** 再次检查授权后应用选择，返回是否确实写入。 */
      apply(value: unknown, signal: AbortSignal): Promise<boolean>
    }
    /** 宿主在技能沉淀开启且操作证据充足时提供。 */
    skill?: {
      /** 只读取操作摘要和已有技能名称。 */
      evidence(signal: AbortSignal): Promise<
        Optional<{
          actions: readonly { operation: string; status: string }[]
          existing: readonly string[]
        }>
      >
      /** 宿主校验草稿并执行审批，仅允许新建技能。 */
      apply(
        value: unknown,
        signal: AbortSignal,
        receipt: { taskId: string; requestId: string }
      ): Promise<'saved' | 'declined' | 'skipped' | 'pending'>
    }
  }
  /** 宿主授权的本地执行上下文身份。缺省不记录私有对话。 */
  routingScope?: string
  /** 宿主已经校验的会话目录。 */
  directory: string
  /** 当前执行上下文的用量账本目录。 */
  ledgerDirectory: string
  /** 来源会话身份。 */
  sessionId: string
  /** 当前任务检查点身份。 */
  taskId: string
  /** 发起本次运行的消息身份。 */
  inputId: string
  /** 已接纳请求，仅供识别意图。 */
  text: string
  /** 其他会话交接时的来源身份。 */
  origin?: string
  /** 从宿主解析辅助驱动，禁用时只记录状态。 */
  model?:
    | ModelDriver
    | ((signal: AbortSignal, purpose?: 'decision') => Promise<ModelDriver>)
    | false
  /** 输出语言。 */
  language: 'zh' | 'en'
  /** 是否在收尾时同时生成用户侧建议。 */
  suggestions: boolean
  /** 调用模型和提交结果前再次核对授权。 */
  authorized(): boolean
}

/** 同一供应商并发池的宿主额度。任务自身的硬预算另行核对。 */
export interface ModelPoolOptions {
  /** 同时打开的真实流总数，至少一个位置留给前台。 */
  readonly capacity: number
  /** 每分钟可选辅助请求的最大派发次数。 */
  readonly callsPerMinute?: number
  /** 每分钟可选辅助请求的总令牌上限。 */
  readonly tokensPerMinute?: number
}
