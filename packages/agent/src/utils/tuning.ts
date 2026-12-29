/** 运行服务的内部默认值。 */
export const AgentTuning = Object.freeze({
  /** 每连续接纳这么多轮无正文的操作，在下一正常请求中提醒一次。 */
  silentTurnsPerUpdate: 8,
  /** 持久事件默认分页条数。 */
  eventPage: 100,
  /** 一次模型回合在首次请求后的最大传输重连次数。 */
  providerRetries: 5,
  /** 限流时用三次等待跨过一分钟，减少向同一配额窗口重发大请求。 */
  rateLimitRetries: 3,
  /** 限流后的首次等待时间，毫秒。 */
  rateLimitDelayMs: 10_000,
  /** 单次重试等待上限，毫秒。 */
  retryMaxDelayMs: 30_000,
  /** 重试时间最多额外增加的比例，避免并发请求同时重发。 */
  retryJitterRatio: 0.2,
  /** 输出被长度上限截断后，自动要求模型拆小重来的次数上限。 */
  truncationRetries: 3,
  /** 服务商拒绝过大的输出上限时，自动回退一档重试的次数上限。 */
  outputLimitRetries: 3,
  /** 未收到结束标记时首次重试的退避，毫秒。 */
  streamRetryDelayMs: 2_000,
  /** 工具拒收后只等计量与结束标记，防止无终态流拖住修复。 */
  rejectionDrainMs: 1_500,
  /** 工具拒收后允许丢弃的尾部内容事件上限，单位为条。 */
  rejectionDrainEvents: 64,
})
/** 上下文规划的缺省值；宿主经 frames.policy 覆盖容量与恢复策略。 */
export const ContextPlanTuning = Object.freeze({
  /** 无可延续的可发送前缀时，剩余不足这么多轮就封段；也是严重预警阈值。 */
  foldTurns: 2,
  /** 无可延续的可发送前缀时，剩余不足这么多轮且处在章节边界就封段。 */
  boundaryTurns: 8,
  /** 封段后剩余仍不足这么多轮，算结构性超载。 */
  minTurns: 4,
  /** 工作窗口上限，token；与模型输入上限取较小值。 */
  windowTokens: 200_000,
  /** 默认缓存优先；仅完整请求放不下时回收，宿主可显式降低历史帧比例。 */
  retainedFrameRatio: 1,
  /** 供应商超窗拒绝与完成检查的修复次数。 */
  recoveryAttempts: 2,
  /** 估算校准取最近多少次实测。 */
  calibrationSamples: 16,
  /** 校准比值上浮的余量，宁可高估。 */
  calibrationMargin: 1.1,
  /** 每轮增长取最近多少个样本。 */
  growthSamples: 8,
  /** 还没有增长样本时，每轮增长按窗口的这个比例估计。 */
  growthSeed: 0.04,
  /** 预测性退卡和封段的最低准入占用；不限制实际超窗、供应商拒绝和显式整理。 */
  forecastFloor: 0.9,
  /** 已保留前缀的工作占用达到窗口这个比例就主动封段；不等实际超窗，并给后续轮次留出余量。 */
  compactRatio: 0.8,
  /** 前缀缓存命中率达到这个比例时，避免零碎的预测性改写，等一次封段集中换前缀。 */
  cacheWarmRatio: 0.5,
  /** 同段实测样本数及自动管理的延迟复核上限。 */
  cacheSamples: 6,
  /** 自动管理中，热前缀最迟复核的输入窗口占用比例。 */
  cacheReviewRatio: 0.92,
  /** 字符密度取最近多少帧。 */
  densitySamples: 8,
  /** 已找到可发送的恢复投影后，最多本地试算几次较大正文。 */
  projectionAttempts: 4,
  /** 最终状态说明使恢复投影略超窗时，每次只收紧这一比例的可选正文。 */
  finalProjectionRatio: 0.9,
  /** 本次运行连续没有进展这么多步，ContextStatus 给出停滞提示。 */
  stallNotice: 3,
  /** 连续没有进展这么多步，本帧尾加反思说明。 */
  stallReflect: 2,
  /** 连续没有进展这么多步，暂停运行等用户。 */
  stallPause: 9,
  /** 一段里缺页至少这么多次、且平均不到 faultTurns 轮一次，按结构性超载处理。 */
  faultCount: 3,
  /** 缺页频率的判断：每这么多轮至少一次。 */
  faultTurns: 4,
})
