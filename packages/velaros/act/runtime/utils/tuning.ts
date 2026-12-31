/** Runtime 的缺省调节参数；宿主显式配置仍优先。 */
export const ActRuntimeTuning = Object.freeze({
  /** 子任务通知到达后，给正在等待它的前台程序留出合并回执的毫秒数。 */
  childReceiptGraceMs: 150,
  /** 额外保留供下一份计划引用的程序终态，不含输出。 */
  recentJobReceipts: 16,
  /** 按需对账的分页大小。 */
  ledgerPage: 32,
  /** 供应商限流未声明退避时，暂缓后台请求的毫秒数。 */
  backgroundCooldownMs: 30_000,
  /** 单次上下文数据响应最多受理的材料调用数。 */
  maintenanceCalls: 16,
  /** 随机帧身份默认取八位十六进制；与既有身份冲突时逐位延长。 */
  frameMarkerChars: 8,
  /** 每帧能力、npm 与 Skill 引子的最大字符数，其余内容从完整目录按需读取。 */
  inventoryChars: 12000,
  /** 环境索引每条用途或诊断的字符上限。 */
  inventorySummaryChars: 180,
  /** 每个可搜索业务模块预留两条完整简介的空间，覆盖项目事务与代码查询。超出时保留方法名与固定选路。 */
  inventoryOperationChars: 360,
  /** 超过操作搜索的默认一页时，首帧按用途展示业务包。 */
  inventoryInlineOperations: 5,
  /** 一帧最多主动提示的操作数。 */
  routeOperations: 2,
  /** 动态选路数组序列化后的 UTF-8 字节上限。 */
  routeBytes: 2200,
  /** 本次输入最多用于精确匹配的字符数。 */
  routeInputChars: 4096,
  /** 当前运行去重的近期操作身份数。 */
  routeSignals: 64,
  /** 一个未消费的操作在同一次提交中最多提示两轮，支持先生成再核验。 */
  routeDeliveries: 2,
  /** 分类从解析驱动开始的总等待上限，毫秒。 */
  routingTimeoutMs: 1800,
  /** 发起分类前应留出的前台响应时间，毫秒。 */
  routingReserveMs: 700,
  /** 选路的保守输入估算上限。 */
  routingInputTokens: 2048,
  /** 只需返回两个编号。 */
  routingOutputTokens: 16,
  /** 操作编号回答的字符上限。 */
  routingAnswerChars: 16,
  /** 分工回答允许两个有界范围。 */
  divisionOutputTokens: 80,
  /** 分工分类的原始回复长度上限。 */
  divisionAnswerChars: 160,
  /** 太短的输入不预支一次分类调用。 */
  divisionMinChars: 40,
  /** 不截断用户约束，超长输入直接交给主线。 */
  divisionMaxChars: 1200,
  /** 每个分工范围的原文长度上限。 */
  divisionScopeChars: 48,
  /** 目录读取不应阻塞业务主线。 */
  peerReadMs: 150,
  /** 只为少数活跃过的会话提供一条简报。 */
  peerCandidates: 6,
  /** 同会话最多保留的选路身份数。 */
  routingCacheSize: 16,
  /** 成功分类的复用上限，命中不延长语义有效期。 */
  routingCacheMs: 300_000,
  /** 当前模型与工作树能力组用于评估的最近付费样本。 */
  routingSamples: 6,
  /** 达到最小样本量后才允许因低收益暂停调用。 */
  routingWarmup: 3,
  /** 连续跳过这些符合条件的新任务后给一次恢复机会。 */
  routingSkips: 3,
  /** 即使任务很少，五分钟后也重新尝试。 */
  routingProbeMs: 300_000,
  /** 当前运行状态的目标字符上限；不可裁剪的事实超过它时明确报告。 */
  stateChars: 8192,
  /** 当前状态细节的软预算份额，必要事实仍由最终请求核对。 */
  stateShare: 0.15,
  /** 状态裁剪须覆盖引用、统计与归档的额外成本，避免小材料越裁越大。 */
  stateMinimumSavings: 1024,
  /** 变化摘要保留的前段；完整补丁按当前状态引用读取。 */
  statePatchChars: 160,
  /** 每条细节引用与裁剪标记的保守字符余量。 */
  stateRecallChars: 256,
  /** 宿主笔记正文每页字符上限。 */
  noteReadChars: 32000,
  /** 一次模型工具交付最多附带的已保存脚本数。 */
  deliveryScripts: 16,
  /** 专项工具在 runtime 分区中保留的事实目录上限。 */
  modelToolContextChars: 32000,
  /** 子任务派发正文内父输入摘录的总字符上限，完整原文仍由普通文件提供。 */
  parentTaskPreviewChars: 8192,
  /** 子任务追踪中单行展示标题的字符上限。 */
  agentTitleChars: 120,
  /** 自动分工的交付正文预览上限，全文仍由结果引用提供。 */
  reviewAnswerChars: 1024,
  /** 原始状态中同类成功回执的汇总起点；模型展示另按实际编码大小选择。 */
  receiptGroupCount: 9,
  /** 同一观察代码连续失败后暂停自动重跑的次数。 */
  observationFailures: 3,
  /** 请求与追踪材料默认字符上限。 */
  frameChars: 1000000,
  /** 单页追踪复用正文的字符上限；超限正文仍读取，但不额外保留在共享缓存。 */
  tracePageCacheChars: 4_000_000,
  /** 单页正文缓存的条目上限，空正文与缺失事实也占一个条目。 */
  tracePageCacheEntries: 4096,
  /** 追踪重建在连续计算达到此时长后归还事件循环，让执行环境准备等 IO 继续。 */
  traceReadSliceMs: 8,
  /** 原始归档单页读取字符上限。 */
  readChars: 60000,
  /** 工作笔记默认分页条目数。 */
  workspacePage: 32,
  /** 每个会话最多缓存的不可变结果分类数；只含正文身份与观察标记。 */
  historyClassificationEntries: 4096,
  /** 协议增量替换条目上限。 */
  edits: 128,
  /** 协议修复默认次数。 */
  protocolRepairs: 2,
  /** 段内一条新历史第一次交付的字符上限；之后同段逐字复用。 */
  segmentEntryChars: 24_000,
  /** 原始输出历史前缀扣除须覆盖范围元数据的额外成本。 */
  materialDeltaSavings: 128,
  /** 一卷规则骨架的字符上限，超出保留首尾。 */
  volumeSkeletonChars: 12_000,
  /** 段起点机械交接的总字符上限，不复制执行正文。 */
  handoffChars: 8_000,
  /** 交接里最近一条模型说明（结论文本）的字符上限；超出截断并保留原引用。 */
  handoffConclusionChars: 1_600,
  /** 交接里每条任务工作事实（决策、假设、未解问题）的字符上限。 */
  handoffFactChars: 600,
  /** 交接每类只选最近几条，额外材料按引用召回。 */
  handoffItems: 6,
  /** 早期任务输入共用的原文额度，优先保留首条和最近的修正。 */
  foldedGoalChars: 8_000,
  /** 单条用户原文首尾合计上限。 */
  foldedGoalEntryChars: 2_000,
  /** 骨架里每条说明文字的字符上限。 */
  volumeLineChars: 160,
  /** 一卷最多记下多少个改过的笔记键。 */
  volumeNotes: 24,
  /** 底座为较早的卷保留多少条摘要/骨架节选，避免每次封段只剩最新一卷。 */
  volumeDigests: 12,
  /** 每卷摘要/骨架节选最多显示多少字符。 */
  volumeDigestChars: 400,
  /** 目录里同一级的卷超过这么多就合并最老的一批。 */
  volumeIndex: 32,
  /** 一次合并多少卷。 */
  volumeMerge: 12,
  /** 底座每张长期单最多列几条。 */
  ledgerItems: 24,
  /** 长期单每条最多显示的字符数；原文按出处召回。 */
  ledgerItemChars: 600,
  /** 长期单超出条数时最多保留几个出处引用。 */
  ledgerSources: 12,
  /** 底座最多列几条段起点之前的任务目标。 */
  foldedGoals: 16,
  /** 一段里某个分区缺页达到这么多次，封段时按它调整笔记份额。 */
  shareFaults: 2,
  /** 笔记份额每次调整的幅度。 */
  shareStep: 0.05,
  /** 本帧尾最多列几条最近的缺页。 */
  recentFaults: 4,
})

/** 自动整理默认值。 */
export const HistoryTuning = Object.freeze({
  /** 串行封段为近期完整交互预留的窗口份额与上限，按上一帧正文密度估算。 */
  recentWindowRatio: 0.15,
  /** 近期完整交互的估算 token 上限。 */
  recentTokens: 100_000,
  /** 串行整理首轮可多读原文，预算包括补读时重发的历史。 */
  serialInputTokens: 24_000,
  /** 串行整理每次响应预留的最大输出 token 数，包含推理。 */
  serialOutputTokens: 8_192,
  /** 新段随摘要展示的执行回执节选条数上限。 */
  serialExcerpts: 4,
  /** 串行整理首轮历史节选的合计字符上限。 */
  serialSourceChars: 48_000,
  /** 串行整理可选的冻结记录条数上限。 */
  serialEntries: 64,
  /** 整次串行整理含补读的输入输出 token 总上限。 */
  serialJobTokens: 64_000,
  /** 串行补读可分三批，最后一轮交付摘要。 */
  serialCalls: 4,
  /** 预整理剩余轮数。 */
  prepareRunwayTurns: 6,
  /** 常规作业的最短间隔。 */
  minIntervalTurns: 4,
  /** 单次作业调用上限。 */
  maxCallsPerJob: 2,
  /** 单次作业 token 总上限。 */
  maxTokensPerJob: 24_000,
  /** 总超时毫秒数。 */
  timeoutMs: 20_000,
  /** 普通窗口准备水位。 */
  prepareRatio: 0.7,
  /** 首请求输入上限。 */
  inputTokens: 8_000,
  /** 单次输出上限。 */
  outputTokens: 3_072,
  /** 小窗口可退回的输出预留。 */
  compactOutputTokens: 1_500,
  /** 结果文本字符数。 */
  resultChars: 3_000,
  /** 原文字符上限。 */
  sourceChars: 12_000,
  /** 单条字符上限。 */
  entryChars: 1_600,
  /** 单批条目数。 */
  entries: 32,
  /** 每次补读条数。 */
  reads: 4,
  /** 补读字符上限。 */
  readChars: 2_000,
  /** 保留原文长度。 */
  recallChars: 240,
  /** 重复缺页门槛。 */
  faults: 2,
  /** 热前缀的最低实测命中比例。 */
  warmRatio: 0.5,
  /** 命中率高时保留的最低准备时间。 */
  warmRunway: 4,
  /** 连续回执与完整余量，给延后及后续准备各留一轮。 */
  deferSamples: 3,
  /** 延后前至少保留的完整轮数，分别用于下一步执行和重新准备。 */
  deferTurns: 2,
  /** 每个延迟窗口保存的最近有效样本数。 */
  timingSamples: 6,
  /** 同段相邻已接纳工作轮的最少间隔样本数。 */
  minIntervals: 3,
  /** 同一整理驱动的最少候选完成样本数。 */
  minDurations: 2,
  /** 相对热缓存占用水位最多提前的工作轮数。 */
  leadTurns: 2,
  /** 每次整理可引用的最多未完成步骤数。 */
  reviewSteps: 3,
  /** 单步复核建议的最大字符数。 */
  checkChars: 160,
  /** 缓存温热且增长缓慢时推迟准备。 */
  warmPrepareRatio: 0.75,
  /** 连续失败时的最大冷却倍数。 */
  maxBackoff: 4,
})

/** 工作简报的目录、上下文、调度和生成上限。 */
export const BriefLimits = Object.freeze({
  /** 每个会话保留的最近任务数。 */
  history: 3,
  /** 复盘与截断恢复共用的总时限，毫秒。 */
  timeoutMs: 180_000,
  /** 首次派发以外的截断重试次数。 */
  truncationRetries: 3,
  /** 每次复盘允许按需批量补读，单批不重复返回证据。 */
  readBatches: 3,
  /** 单次处理事实或计划步骤的数量上限。 */
  facts: 24,
  /** 单项执行证据的字符上限。 */
  factChars: 320,
  /** 请求和最终回答各自的字符上限。 */
  textChars: 800,
  /** 短摘要字符上限。 */
  summary: 120,
  /** 每个简报列表的条目数上限。 */
  items: 5,
  /** 小窗口回退输出预算，令牌数。 */
  outputTokens: 800,
  /** 最终交付核对和建议共用的输出预算，令牌数。 */
  finalOutputTokens: 4_096,
  /** 维护输入预算，令牌数。 */
  inputTokens: 5200,
  /** 单次模型响应的字符上限。 */
  answerChars: 16_384,
  /** 单次可返回的后续建议条数。 */
  suggestions: 3,
})

/** 供应商池用滚动窗口保护前台和当前任务的辅助工作。 */
export const ModelPoolLimits = Object.freeze({
  /** 实际结算后继续占用额度的窗口。 */
  windowMs: 60_000,
  /** 可选推理每分钟上限。 */
  calls: 60,
  /** 四次完整历史作业的额度。 */
  tokens: 96_000,
  /** 低优先级任务使用的额度占比。 */
  optionalShare: 0.75,
  /** 每个供应商等待中的可选请求数。 */
  pending: 24,
  /** 会阻塞主线的可选分类最多等候的毫秒数。 */
  decisionWaitMs: 120,
  /** 自动历史压缩可等候的毫秒数。 */
  historyWaitMs: 4000,
  /** 收尾简报可等候的毫秒数。 */
  briefWaitMs: 6000,
  /** 项目记忆可等候的毫秒数。 */
  memoryWaitMs: 3000,
})
