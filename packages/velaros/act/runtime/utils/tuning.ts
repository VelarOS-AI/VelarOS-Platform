/** Runtime 的缺省调节参数；宿主显式配置仍优先。 */
export const ActRuntimeTuning = Object.freeze({
  /** 单次上下文数据响应最多受理的材料调用数。 */
  maintenanceCalls: 16,
  /** 随机帧身份默认取八位十六进制；与既有身份冲突时逐位延长。 */
  frameMarkerChars: 8,
  /** 常驻能力索引的软字符配额；剩余完整目录从 modules.list 分页读取。 */
  /** 每帧能力、npm 与 Skill 引子的最大字符数，其余内容从完整目录按需读取。 */
  inventoryChars: 12000,
  /** 环境索引中每条用途或读取诊断的展示上限。 */
  inventorySummaryChars: 180,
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
  /** 交接每类只选最近几条，额外材料按引用召回。 */
  handoffItems: 6,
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
