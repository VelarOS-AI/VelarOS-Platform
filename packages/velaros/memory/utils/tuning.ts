/** 记忆目录读取的内部参数。 */
export const MemoryTuning = Object.freeze({
  /** 一次只读取有限个文件，避免大量记忆同时占用文件句柄和缓冲区。 */
  readBatchSize: 16,
  /** 新任务首帧最多匹配最近多少条本地手动条目。 */
  manualCandidates: 32,
})
