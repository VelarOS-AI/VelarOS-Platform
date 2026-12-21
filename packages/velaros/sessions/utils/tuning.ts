/** 会话目录只展示短任务简报，控制磁盘和调用开销。 */
export const SessionHistoryLimits = Object.freeze({
  /** 每个会话的最近任务数。 */
  count: 3,
  /** 单条任务摘要最多保留的字符数。 */
  summaryChars: 96,
})
