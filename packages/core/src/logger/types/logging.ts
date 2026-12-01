import type { LogTransport } from '../contract/requires.js'
import type { AppErrorOptions } from '@velaros-ai/core/error'

import type { Logger } from '@velaros-ai/core/logger'

export type LogLevel = 'trace' | 'debug' | 'info' | 'success' | 'warn' | 'error' | 'fatal'

export type LogEnvironment = 'development' | 'production' | 'test'

export type LogPlatform =
  | 'browser'
  | 'electron-main'
  | 'electron-renderer'
  | 'worker'
  | 'node'
  | 'unknown'

export type LogContext = Record<string, unknown>

export interface LogRuntimeOptions {
  appName?: string
  serviceName?: string
  environment?: LogEnvironment
  platform?: LogPlatform
  level?: LogLevel
  consoleEnabled?: boolean
  staticContext?: LogContext
}

export type LogErrorOptions = AppErrorOptions

export interface LogMessageRecord {
  kind: 'message'
  scope: string
  level: LogLevel
  message: string
  args: unknown[]
  error?: unknown
  timestamp: Date
  environment: LogEnvironment
  platform: LogPlatform
  appName?: string
  serviceName?: string
  context: LogContext
}

export interface LogEventRecord {
  kind: 'event'
  scope: string
  name: string
  payload: LogContext
  timestamp: Date
  environment: LogEnvironment
  platform: LogPlatform
  appName?: string
  serviceName?: string
  context: LogContext
}

export type LogRecord = LogMessageRecord | LogEventRecord

export interface GlobalLog {
  configure(options: Partial<LogRuntimeOptions>): void
  setLevel(level: LogLevel): void
  pause(): void
  resume(): void
  tag(scope: string, context?: LogContext): Logger
  event(name: string, payload?: LogContext): void
  addTransport(transport: LogTransport): void
  tryAddTransport(transport: LogTransport): boolean
  removeTransport(id: string): boolean
  hasTransport(id: string): boolean
  listTransports(): string[]
  /** 等待已接受的写入与全部输出端刷新；刷新失败聚合上抛。 */
  flush(): Promise<void>
  /** 完成全部刷新和回收，即使某一端失败也不跳过其余端口；失败聚合上抛。 */
  dispose(): Promise<void>
}

export interface CallbackTransportOptions {
  id?: string
  enabled?: boolean
  minLevel?: LogLevel
  accepts?: (record: LogRecord) => boolean
  write: (record: LogRecord) => void | Promise<void>
  flush?: () => void | Promise<void>
  dispose?: () => void | Promise<void>
}

export interface MemoryTransport extends LogTransport {
  readonly records: readonly LogRecord[]
  clear(): void
}

export interface MemoryTransportOptions {
  id?: string
  limit?: number
  accepts?: LogTransport['accepts']
  minLevel?: LogLevel
}

export type ConsoleMethod = 'log' | 'info' | 'warn' | 'error'

export interface GuardedConsoleStream {
  destroyed?: boolean
  writableEnded?: boolean
  on?: (event: 'error', listener: (error: unknown) => void) => unknown
}

export interface ConsoleStreamState {
  faulted: boolean
}

export type RuntimeState = {
  appName?: string
  serviceName?: string
  environment: LogEnvironment
  platform: LogPlatform
  level: LogLevel
  consoleEnabled: boolean
  staticContext: LogContext
}

export type WriteMessageOptions = {
  level: LogLevel
  scope: string
  message: string
  args: unknown[]
  context: LogContext
  error?: unknown
}

export type WriteEventOptions = {
  scope: string
  name: string
  payload: LogContext
  context: LogContext
}

export interface FileLogTransportOptions {
  /** 运行时中的唯一 transport 标识。 */
  id?: string
  /** 文件基名；写入时按记录的本地日期加后缀。 */
  filePath: string
  /** 最低日志级别，由日志运行时过滤。 */
  minLevel?: LogLevel
  /** 宿主对记录的额外筛选。 */
  accepts?: LogTransport['accepts']
}

export type ImportMetaEnv = {
  DEV?: boolean
  PROD?: boolean
  MODE?: string
}
