import type { LogTransport } from '../contract/requires.js'
import type { ImportMetaEnv, LogRuntimeOptions, RuntimeState } from '../types/logging.js'
import { isFunction, isObject, isPresent, isString } from '../../utils/data/typeGuards.js'

import { isEmpty } from '../../utils/data/array.js'

import type {
  LogContext,
  LogEnvironment,
  LogErrorOptions,
  LogLevel,
  LogMessageRecord,
  LogPlatform,
  LogRecord,
} from '../types/logging.js'

export const LEVEL_TO_NUMERIC: Record<LogLevel, number> = {
  trace: 0,
  debug: 1,
  info: 2,
  success: 2,
  warn: 3,
  error: 4,
  fatal: 5,
}

export const LEVEL_TO_CONSOLE_METHOD: Record<LogLevel, 'log' | 'info' | 'warn' | 'error'> = {
  trace: 'log',
  debug: 'log',
  info: 'info',
  success: 'info',
  warn: 'warn',
  error: 'error',
  fatal: 'error',
}

export const LEVEL_TO_PREFIX: Record<LogLevel, string> = {
  trace: '[TRC]',
  debug: '[DBG]',
  info: '[INF]',
  success: '[SUC]',
  warn: '[WRN]',
  error: '[ERR]',
  fatal: '[FTL]',
}

const ANSI_RESET = '\u001B[0m'
const ANSI_MUTED = '\u001B[90m'

const LEVEL_TO_ANSI_COLOR: Record<LogLevel, string> = {
  trace: ANSI_MUTED,
  debug: '\u001B[36m',
  info: '\u001B[34m',
  success: '\u001B[32m',
  warn: '\u001B[33m',
  error: '\u001B[31m',
  fatal: '\u001B[35m',
}

/** 根据运行时信息判断日志环境。 */
export function detectEnvironment(): LogEnvironment {
  const metaEnv = (import.meta as ImportMeta & { env?: ImportMetaEnv }).env
  const mode = isString(metaEnv?.MODE) ? metaEnv.MODE : undefined
  const nodeEnv = getGlobalProcess()?.env?.NODE_ENV

  if (mode === 'test' || nodeEnv === 'test') return 'test'
  if (mode === 'production' || metaEnv?.PROD || nodeEnv === 'production') return 'production'
  return 'development'
}

/** 根据宿主信息判断日志平台。 */
export function detectPlatform(): LogPlatform {
  const processRef = getGlobalProcess()
  const globalRef = globalThis as {
    window?: unknown
    document?: unknown
    self?: unknown
  }

  if (processRef?.versions?.electron)
    return processRef.type === 'renderer' ? 'electron-renderer' : 'electron-main'
  if (isPresent(globalRef.window) && isPresent(globalRef.document)) return 'browser'
  if (isPresent(globalRef.self) && !isPresent(globalRef.window)) return 'worker'
  if (processRef?.versions?.node) return 'node'
  return 'unknown'
}

/** 按运行环境选择默认日志级别。 */
export function detectLevel(environment: LogEnvironment): LogLevel {
  return environment === 'development' ? 'debug' : 'info'
}

/** 判断输出端是否接收这条记录。 */
export function shouldDispatch(record: LogRecord, transport: LogTransport): boolean {
  if (Object.is(transport.enabled, false)) return false
  if (transport.accepts && !transport.accepts(record)) return false
  if (record.kind === 'message' && transport.minLevel)
    return LEVEL_TO_NUMERIC[record.level] >= LEVEL_TO_NUMERIC[transport.minLevel]
  return true
}

/** 按顺序合并分域上下文。 */
export function mergeContext(...parts: Array<LogContext | undefined>): LogContext {
  return Object.assign({}, ...filterDefined(parts))
}

/** 把分域上下文合并进错误选项。 */
export function mergeErrorOptions(
  baseContext: LogContext,
  options: LogErrorOptions
): LogErrorOptions {
  return {
    ...options,
    context: mergeContext(baseContext, options.context),
  }
}

/** 组装控制台调用的参数。 */
export function buildConsolePayload(record: LogMessageRecord): unknown[] {
  const payload: unknown[] = [record.message]

  if (!isEmpty(record.args)) {
    payload.push(...record.args)
  }

  if (isPresent(record.error)) {
    payload.push(record.error)
  }

  if (!isEmpty(Object.keys(record.context))) {
    payload.push({ context: record.context })
  }

  return payload
}

/** 格式化面向控制台的时间。 */
export function formatTimestamp(date: Date): string {
  return date.toTimeString().slice(0, 8)
}

/** 组装控制台的级别、时间与分域标签。 */
export function formatConsoleTag(level: LogLevel, timestamp: Date, scope: string): string {
  return [
    colorizeMuted(formatTimestamp(timestamp)),
    colorizeLevel(level, LEVEL_TO_PREFIX[level]),
    colorizeMuted(`[${scope}]`),
  ].join(' ')
}

/** 为控制台级别添加颜色。 */
function colorizeLevel(level: LogLevel, value: string): string {
  return colorize(value, LEVEL_TO_ANSI_COLOR[level])
}

/** 用弱化颜色显示时间和分域。 */
function colorizeMuted(value: string): string {
  return colorize(value, ANSI_MUTED)
}

/** 按控制台能力添加颜色。 */
function colorize(value: string, color: string): string {
  return `${color}${value}${ANSI_RESET}`
}

/** 读取存在时的宿主进程信息。 */
export function getGlobalProcess():
  | {
      env?: Record<string, string>
      versions?: Record<string, string>
      type?: string
    }
  | undefined {
  return (
    globalThis as {
      process?: {
        env?: Record<string, string>
        versions?: Record<string, string>
        type?: string
      }
    }
  ).process
}

/** 识别输出端返回的异步操作。 */
export function isPromiseLike(value: unknown): value is PromiseLike<void> {
  return isObject(value) && isFunction((value as PromiseLike<void>).then)
}

/** 过滤未定义项。 */
export function filterDefined<T>(values: Array<T | undefined>): T[] {
  return values.filter((value): value is T => isPresent(value))
}

/** 归并宿主配置与日志默认值。 */
export function resolveState(options: LogRuntimeOptions): RuntimeState {
  const environment = options.environment ?? detectEnvironment()

  return {
    appName: options.appName,
    serviceName: options.serviceName,
    environment,
    platform: options.platform ?? detectPlatform(),
    level: options.level ?? detectLevel(environment),
    consoleEnabled: options.consoleEnabled ?? true,
    staticContext: options.staticContext ? { ...options.staticContext } : {},
  }
}
