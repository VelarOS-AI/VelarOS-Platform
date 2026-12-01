import type { LoggerErrorCodes } from '../logger/contract/constants.js'

export type ErrorCode =
  | 'UNKNOWN'
  | 'NETWORK'
  | 'IPC'
  | 'PERMISSION'
  | 'PLATFORM'
  /** 入参、配置或数据不合法；调用方改了再来。 */
  | 'VALIDATION'
  | 'NOT_FOUND'
  | 'TIMEOUT'
  /** 能力当下不可用（后端没装、没就绪、被关掉）；调用方应当降级，而不是当成失败重试。 */
  | 'UNAVAILABLE'
  | 'ASSERTION'
  /** 内部约定被破坏（状态、索引或合同对不上），不是调用方的错。 */
  | 'INVARIANT'
  /** 操作被取消或中止。 */
  | 'CANCELLED'
  /** 与并发的另一次操作或已有状态冲突（版本已变、已有活动运行、已被占用），重新读取后再来。 */
  | 'CONFLICT'
  /** 资源已经关闭、回收或退出，不能再用。 */
  | 'CLOSED'
  /** 对端（模型供应商、子进程、远程节点、语言服务）违反了通信约定。 */
  | 'PROTOCOL'
  /** 超出数量、体量、预算或配额上限。 */
  | 'LIMIT'
  | (typeof LoggerErrorCodes)[keyof typeof LoggerErrorCodes]
  | (string & {})

export type ErrorContext = Record<string, unknown>

export interface AppErrorOptions {
  code?: ErrorCode
  cause?: unknown
  context?: ErrorContext
}

export interface SerializedError {
  code: ErrorCode
  message: string
  context?: ErrorContext
}

export type NamedErrorName = 'AbortError' | 'TimeoutError'
