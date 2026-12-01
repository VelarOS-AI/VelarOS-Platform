/** 记忆目录读取的内部参数。 */
export const MemoryTuning = Object.freeze({
  /** 一次只读取有限个文件，避免大量记忆同时占用文件句柄和缓冲区。 */
  readBatchSize: 16,
})
