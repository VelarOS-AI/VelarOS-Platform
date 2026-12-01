import type { LogTransport } from '../contract/requires.js'
import { consoleStreamGuard } from './ConsoleStreamGuard.js'
import { resolveState } from '../utils/helpers.js'
import { AppError } from '@velaros-ai/core/error'
import { isPresent } from '../../utils/data/typeGuards.js'

import { isEmpty } from '../../utils/data/array.js'

import { LogAssertionError } from './LogAssertionError.js'
import { LogError } from './LogError.js'
import {
  buildConsolePayload,
  formatConsoleTag,
  isPromiseLike,
  LEVEL_TO_CONSOLE_METHOD,
  LEVEL_TO_NUMERIC,
  mergeContext,
  shouldDispatch,
} from '../utils/helpers.js'
import { Logger } from './Logger.js'
import type {
  GlobalLog,
  LogContext,
  LogErrorOptions,
  LogEventRecord,
  LogLevel,
  LogMessageRecord,
  LogRecord,
  LogRuntimeOptions,
  RuntimeState,
  WriteEventOptions,
  WriteMessageOptions,
} from '../types/logging.js'

/** 日志运行时与分域日志之间的调用面。 */
export interface LogRuntimeApi extends GlobalLog {
  /** 构造带分域的断言错误。 */
  createAssertionError(scope: string, message: string, options?: LogErrorOptions): LogAssertionError
  /** 构造带分域的业务错误。 */
  createFailureError(scope: string, message: string, options?: LogErrorOptions): LogError
  /** 接收分域消息和上下文。 */
  writeMessage(options: WriteMessageOptions): void
  /** 接收分域事件和载荷。 */
  writeEvent(options: WriteEventOptions): void
}

export class LogRuntime implements LogRuntimeApi {
  private static readonly ConsoleTransportId = '__console__'
  private readonly transports = new Map<string, LogTransport>()
  private readonly pendingTasks = new Set<Promise<void>>()
  private pausedRecords: LogRecord[] = []
  private isPaused = false
  private state: RuntimeState

  constructor(options: LogRuntimeOptions = {}) {
    this.state = resolveState(options)
    this.addTransport({
      id: LogRuntime.ConsoleTransportId,
      write: (record) => this.writeToConsole(record),
    })
  }

  public configure(options: Partial<LogRuntimeOptions>): void {
    this.state = resolveState({
      ...this.state,
      ...options,
      staticContext: options.staticContext
        ? mergeContext(this.state.staticContext, options.staticContext)
        : this.state.staticContext,
    })
  }

  public setLevel(level: LogLevel): void {
    this.configure({ level })
  }

  public pause(): void {
    this.isPaused = true
  }

  public resume(): void {
    if (!this.isPaused) return

    this.isPaused = false
    const buffered = [...this.pausedRecords]
    this.pausedRecords = []
    for (const record of buffered) {
      this.dispatch(record)
    }
  }

  public tag(scope: string, context: LogContext = {}): Logger {
    return new Logger(this, scope, context)
  }

  public event(name: string, payload: LogContext = {}): void {
    this.writeEvent({
      scope: 'App',
      name,
      payload,
      context: {},
    })
  }

  public addTransport(transport: LogTransport): void {
    if (this.transports.has(transport.id)) {
      throw new LogError('LogRuntime', `已经有同名的日志输出端了：${transport.id}`)
    }

    this.transports.set(transport.id, transport)
  }

  public tryAddTransport(transport: LogTransport): boolean {
    if (this.transports.has(transport.id)) return false

    this.transports.set(transport.id, transport)
    return true
  }

  public removeTransport(id: string): boolean {
    const transport = this.transports.get(id)
    if (!isPresent(transport)) return false

    this.transports.delete(id)
    this.observeTransport(transport.id, () => transport.dispose?.())
    return true
  }

  public hasTransport(id: string): boolean {
    return this.transports.has(id)
  }

  public listTransports(): string[] {
    return Array.from(this.transports.keys())
  }

  public async flush(): Promise<void> {
    const failures = await this.flushTransports()
    if (!isEmpty(failures))
      throw AppError.withFields('UNAVAILABLE', '日志输出端刷新失败', { errors: [...failures] })
  }

  public async dispose(): Promise<void> {
    const failures = [
      ...(await this.flushTransports()),
      ...(await this.settleTransports('dispose')),
    ]
    if (!isEmpty(failures))
      throw AppError.withFields('UNAVAILABLE', '日志输出端回收失败', { errors: [...failures] })
  }

  public createAssertionError(
    scope: string,
    message: string,
    options: LogErrorOptions = {}
  ): LogAssertionError {
    return new LogAssertionError(scope, message, options)
  }

  public createFailureError(
    scope: string,
    message: string,
    options: LogErrorOptions = {}
  ): LogError {
    return new LogError(scope, message, options)
  }

  public writeMessage(options: WriteMessageOptions): void {
    const record: LogMessageRecord = {
      kind: 'message',
      scope: options.scope,
      level: options.level,
      message: options.message,
      args: [...options.args],
      error: options.error,
      timestamp: new Date(),
      environment: this.state.environment,
      platform: this.state.platform,
      appName: this.state.appName,
      serviceName: this.state.serviceName,
      context: mergeContext(this.state.staticContext, options.context),
    }

    this.emit(record)
  }

  public writeEvent(options: WriteEventOptions): void {
    const record: LogEventRecord = {
      kind: 'event',
      scope: options.scope,
      name: options.name,
      payload: options.payload,
      timestamp: new Date(),
      environment: this.state.environment,
      platform: this.state.platform,
      appName: this.state.appName,
      serviceName: this.state.serviceName,
      context: mergeContext(this.state.staticContext, options.context),
    }

    this.emit(record)
  }

  private emit(record: LogRecord): void {
    if (record.kind === 'message' && !this.shouldLog(record.level)) return

    if (this.isPaused) {
      this.pausedRecords.push(record)
      return
    }

    this.dispatch(record)
  }

  private shouldLog(level: LogLevel): boolean {
    return LEVEL_TO_NUMERIC[level] >= LEVEL_TO_NUMERIC[this.state.level]
  }

  private dispatch(record: LogRecord): void {
    for (const transport of this.transports.values()) {
      this.observeTransport(transport.id, () => {
        if (shouldDispatch(record, transport)) return transport.write(record)
      })
    }
  }

  /** 日常日志与移除操作不把输出端的故障传播给业务调用方。 */
  private observeTransport(transportId: string, operation: () => void | Promise<void>): void {
    try {
      this.track(operation(), transportId)
    } catch (error) {
      consoleStreamGuard.reportFailure(transportId, error)
    }
  }

  /** 等已接受的写入收束，再由各输出端报告其刷新结果。 */
  private async flushTransports(): Promise<unknown[]> {
    await Promise.allSettled([...this.pendingTasks])
    return this.settleTransports('flush')
  }

  /** 同步抛错与异步拒绝都只属于该输出端，其他输出端仍要完成收尾。 */
  private async settleTransports(operation: 'flush' | 'dispose'): Promise<unknown[]> {
    const results = await Promise.allSettled(
      [...this.transports.values()].map(async (transport) => transport[operation]?.())
    )
    return results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
  }

  private writeToConsole(record: LogRecord): void {
    if (!this.state.consoleEnabled || record.kind !== 'message') return

    const method = LEVEL_TO_CONSOLE_METHOD[record.level]
    if (!consoleStreamGuard.prepare(method)) return
    const tag = formatConsoleTag(record.level, record.timestamp, record.scope)
    const payload = buildConsolePayload(record)

    try {
      console[method](tag, ...payload)
    } catch {
      consoleStreamGuard.markFaulted(method)
      // stdout/stderr 写入失败（EIO/EPIPE，如父进程关闭了管道、终端断开、dev 启动进程退出）
      // 时静默丢弃这条日志。异步 error 由 prepareConsoleStream 注册的流级监听隔离；同步异常
      // 在这里隔离。一次控制台写入失败绝不能冒泡成 uncaughtException 把主进程拖崩。
    }
  }

  private track(task: void | Promise<void>, transportId = LogRuntime.ConsoleTransportId): void {
    if (!isPromiseLike(task)) return

    const pending = Promise.resolve(task)
    this.pendingTasks.add(pending)
    pending
      .catch((error) => {
        consoleStreamGuard.reportFailure(transportId, error)
      })
      .finally(() => {
        this.pendingTasks.delete(pending)
      })
  }
}

export const logRuntime: LogRuntime = new LogRuntime()

export const LoggerFactory: { create(scope: string, context?: LogContext): Logger } = {
  create(scope: string, context: LogContext = {}): Logger {
    return logRuntime.tag(scope, context)
  },
}
