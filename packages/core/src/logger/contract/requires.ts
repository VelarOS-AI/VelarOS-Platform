import type { LogLevel, LogRecord } from '../types/logging.js'

/** 宿主接入日志的输出端。 */
export interface LogTransport {
  /** 标识同一运行时中的输出端。 */
  id: string
  /** 标明输出端是否接收记录。 */
  enabled?: boolean
  /** 此输出端接收的最低级别。 */
  minLevel?: LogLevel
  /** 按输出端规则筛选记录。 */
  accepts?: (record: LogRecord) => boolean
  /** 接收一条符合条件的记录。 */
  write: (record: LogRecord) => void | Promise<void>
  /** 同步已接收的记录。 */
  flush?: () => void | Promise<void>
  /** 释放输出端资源。 */
  dispose?: () => void | Promise<void>
}
