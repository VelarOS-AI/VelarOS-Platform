export { LogAssertionError } from './impl/LogAssertionError.js'
export { LogError } from './impl/LogError.js'
export { Logger } from './impl/Logger.js'
export { logRuntime as Log, LoggerFactory, logRuntime } from './impl/LogRuntime.js'
export { LogRuntime } from './impl/LogRuntime.js'
export { createCallbackTransport, createMemoryTransport } from './utils/transports.js'
export type {
  CallbackTransportOptions,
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
} from './types/logging.js'

export type { LogTransport } from './contract/requires.js'
export type { ScopedLog } from './impl/Logger.js'
