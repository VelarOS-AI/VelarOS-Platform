/** 日志的公开构造器、实例和输出端工厂。 */
export { LogAssertionError } from '../impl/LogAssertionError.js'
export { LogError } from '../impl/LogError.js'
export { Logger } from '../impl/Logger.js'
export { LogRuntime, LoggerFactory, logRuntime } from '../impl/LogRuntime.js'
export { createCallbackTransport, createMemoryTransport } from '../utils/transports.js'
export { createFileLogTransport, resolveDatedLogFilePath } from '../utils/file-transport.js'
export type {
  CallbackTransportOptions,
  FileLogTransportOptions,
  GlobalLog,
  LogContext,
  LogEnvironment,
  LogErrorOptions,
  LogEventRecord,
  LogLevel,
  LogMessageRecord,
  LogPlatform,
  LogRecord,
  LogRuntimeOptions,
  MemoryTransport,
  MemoryTransportOptions,
} from '../types/logging.js'

export type { ScopedLog } from '../impl/Logger.js'
