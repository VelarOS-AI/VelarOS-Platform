/** 2026-10-07 同模型任务对照：tools 10/12、text 7/12；调用方可通过 protocol.transport 覆盖。 */
export const DefaultScriptProtocolTransport = 'tools' as const

/** 宿主未指定时使用标准工作流。 */
export const DefaultWorkflowDepth = 'high' as const

/** 自动装配的高级检索使用有限预算，调用额度包含最后一轮交付。 */
export const DefaultEvidenceSearch = Object.freeze({
  /** 模型调用次数，包含收尾。 */
  modelCalls: 8,
  /** 整次检索的时限，毫秒。 */
  timeoutMs: 180_000,
  /** 单次模型调用的时限，毫秒。 */
  callTimeoutMs: 45_000,
  /** 为结论交付预留的时间，毫秒。 */
  finalizationMs: 30_000,
  /** 单次模型回复的最大令牌数。 */
  outputTokens: 4096,
  /** 搜索状态投影的最大字符数。 */
  projectionChars: 24_000,
  /** 可执行的来源查询次数。 */
  sourceQueries: 24,
  /** 接收的候选总数。 */
  candidates: 64,
  /** 可执行的证据读取次数。 */
  reads: 32,
  /** 读取证据的字节总数。 */
  readBytes: 512_000,
})

/** 工作树的阶段及展示顺序。 */
export const WorkflowStages = Object.freeze([
  'orient',
  'investigate',
  'execute',
  'verify',
  'finish',
] as const)

/** MCP 连接和请求的缺省时限。 */
export const McpLimits = Object.freeze({
  /** 建立连接的缺省时限，毫秒。 */
  connectTimeoutMs: 30_000,
  /** 单次调用的缺省时限，毫秒。 */
  callTimeoutMs: 120_000,
})

/** 装配层稳定身份。 */
export const VelarosRuntimeContract = Object.freeze({
  /** 标准模块契约代际。 */
  schemaRevision: '16',
  /** 标准模块实例代际。 */
  generation: 1,
})

/** 协议接收的有界默认值。 */
export const ScriptProtocolLimits = Object.freeze({
  /** 单条协议响应字符上限。 */
  maxChars: 512_000,
  /** 单条控制头字符上限。 */
  maxHeaderChars: 32_768,
  /** 控制段闭合后、下一有效内容前的连续空白上限；不限制段内原文。 */
  maxIdleWhitespaceChars: 4_096,
  /** 单次响应声明块上限。 */
  maxBlocks: 32,
  /** 后台脚本默认并发数。 */
  concurrency: 4,
})

/** 可信观察探测的有限时限与身份长度。 */
export const ObservationReuseLimits = Object.freeze({
  /** 一次权限范围与版本联合探测的缺省毫秒数。 */
  probeTimeoutMs: 250,
  /** 宿主可配置的最大探测毫秒数。 */
  maxProbeTimeoutMs: 30_000,
  /** 宿主范围、提供者生命周期及代次身份的字符上限。 */
  identityChars: 2_048,
})

/** observe 当前状态与显式历史片段的动态展示边界。 */
export const ObservationLimits = Object.freeze({
  /** 模型登记的持续观察最多占用的已接纳业务轮数。 */
  leaseTurns: 6,
  /** 当前观察业务材料的默认 UTF-16 字符数。 */
  defaultChars: 2_048,
  /** 当前观察与显式历史材料合计的最大 UTF-16 字符数。 */
  maxChars: 4_096,
  /** 历史目录默认返回的条目数。 */
  defaultList: 10,
  /** 历史目录单页最多返回的条目数。 */
  maxList: 20,
  /** 历史局部正文默认读取的 UTF-16 字符数。 */
  defaultReadChars: 1_024,
  /** 历史局部正文单次最多读取的 UTF-16 字符数。 */
  maxReadChars: 2_048,
})

/** 主干缺省预算，覆盖模型回合、请求投影和恢复材料。 */
export const VelarosRunLimits = Object.freeze({
  /** 一次用户运行最多推进的模型回合。 */
  turns: 10_000,
  /** 每次请求预留输出。 */
  outputTokens: 4_096,
  /** 编码和计数的独立误差余量。 */
  safetyTokens: 1_024,
  /** 单次构造活动投影的字符硬上限。 */
  projectionChars: 1_000_000,
  /** 恢复视图的原文摘录上限。 */
  recoveryChars: 6_000,
  /** 一次运行的墙钟上限。 */
  timeoutMs: 86_400_000,
})

/** 业务子任务保留足够的独立工作空间，同时受祖先的剩余额度约束。 */
export const VelarosAgentBudget = Object.freeze({
  /** 一个业务子任务及其模型工具的累计调用上限。 */
  modelCalls: 512,
  /** 一个业务子任务及其模型工具的累计 token 上限。 */
  modelTokens: 4_000_000,
})

/** 业务支线的缺省一次运行预算；宿主可以按任务配置覆盖。 */
export const VelarosAgentRunLimits = Object.freeze({
  ...VelarosRunLimits,
  /** 一次业务子任务最多推进的模型回合。 */
  turns: 256,
  /** 一次业务子任务的墙钟上限，毫秒。 */
  timeoutMs: 3_600_000,
})

/** 主线与模型工具共享的调度缺省上限。 */
export const ModelToolLimits = Object.freeze({
  /** 根为 0，业务子任务为 1，其单一职责工具为 2。 */
  maxDepth: 2,
  /** 每个父会话累计业务工具数。 */
  maxChildren: 256,
  /** 根会话累计业务工具数。 */
  maxSessions: 1_024,
  /** 真正在模型服务中执行的调用数。 */
  concurrency: 4,
})

/** 整理任务可由宿主覆盖的缺省资源档位。 */
export const ContextMaintenanceLimits = Object.freeze({
  /** 含最后直接交付轮的最大调用数。 */
  modelCalls: 24,
  /** 累计预留 token 上限。 */
  modelTokens: 1_000_000,
  /** 在探索之前保留的最终报告请求额度。 */
  finalizationTokens: 65_536,
  /** 单次探索请求的毫秒上限。 */
  callTimeoutMs: 120_000,
  /** 最后一轮交付预留毫秒数。 */
  finalizationMs: 90_000,
  /** 一次整理活动的总毫秒上限。 */
  timeoutMs: 1_200_000,
  /** 每次输出 token 上限。 */
  outputTokens: 8_192,
  /** 整理会话的活动正文字符上限。 */
  projectionChars: 64_000,
  /** 一次整理最多读取的原文字符数。 */
  readChars: 2_000_000,
  /** 目录和原文访问次数上限。 */
  reads: 256,
})

/** 整理材料分页的缺省容量与单页上限（上限写在 velaros:context-materials 的声明里）。 */
export const ContextMaintenanceReadLimits = Object.freeze({
  /** 默认正文页字符数。 */
  pageChars: 12_000,
  /** 单页正文字符上限。 */
  maxPageChars: 32_000,
  /** 默认元数据页条目数。 */
  pageItems: 32,
  /** 单页元数据条目上限。 */
  maxPageItems: 64,
})

/** 声明式入口的缺省运行窗口预算，宿主可按真实模型覆盖。 */
export const RuntimeModelLimits = Object.freeze({
  /** 运行时采用的总窗口预算。 */
  contextTokens: 128_000,
  /** 请求输入预算。 */
  inputTokens: 110_000,
  /** 每轮输出预留。 */
  outputTokens: 32_000,
})
/** 执行观测的存储、读取与控制通道边界。 */
export const ExecutionObservabilityLimits = Object.freeze({
  /** 每次读取默认字符数。 */
  pageChars: 8000,
  /** 每次读取字符上限。 */
  maxPageChars: 16000,
  /** 每个作业保留的末尾字符数。 */
  retainedChars: 32768,
  /** 交错输出保留段数上限。 */
  chunks: 512,
  /** 独立控制程序的最大计时。 */
  controlTimeoutMs: 5000,
  /** 持久输出合并的毫秒间隔。 */
  flushMs: 1000,
  /** 过程输出合并唤醒的毫秒间隔。 */
  wakeMs: 60000,
})

/** 已完成任务的宿主材料分页默认值。 */
export const TaskMaterialLimits = Object.freeze({
  /** 一页最多返回的任务材料索引条数。 */
  pageItems: 32,
  /** 单次读取默认返回的正文字符数。 */
  pageChars: 8000,
})

/** 后台记忆整理使用独立、有限的运行预算。 */
export const MemoryConsolidationLimits = Object.freeze({
  /** 私有库首帧定向探查的键数上限，包含沟通偏好和任务主题。 */
  privateLookups: 10,
  /** 自动写入候选的原句字符上限。 */
  statementChars: 100,
  /** 从混合输入中选择唯一约定时允许的独立语句数。 */
  sentences: 8,
  /** 未登记的主题交给助手选择的候选词数上限。 */
  subjectChoices: 2,
  /** 单次作业包含解析模型的总时限。 */
  timeoutMs: 12_000,
  /** 只核对完整短输入。 */
  readChars: 4000,
  /** 每个宿主最多保留的作业数。 */
  pending: 16,
  /** 输出仅允许提案或放弃。 */
  outputTokens: 256,
})
