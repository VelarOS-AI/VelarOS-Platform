import { isPresent } from '../../utils/data/typeGuards.js'

import { mergeContext, mergeErrorOptions } from '../utils/helpers.js'
import type { LogRuntime } from './LogRuntime.js'
import type { LogContext, LogErrorOptions, LogLevel } from '../types/logging.js'

/** 分域日志的实例操作。 */
export interface ScopedLog {
  /** 当前分域名。 */
  readonly scope: string
  /** 创建继承上下文的子分域。 */
  child(scope: string, context?: LogContext): ScopedLog
  /** 创建追加上下文的日志实例。 */
  withContext(context: LogContext): ScopedLog
  /** 写入跟踪消息。 */
  trace(message: string, ...args: unknown[]): void
  /** 写入调试消息。 */
  debug(message: string, ...args: unknown[]): void
  /** 写入信息消息。 */
  info(message: string, ...args: unknown[]): void
  /** 写入成功消息。 */
  success(message: string, ...args: unknown[]): void
  /** 写入警告消息。 */
  warn(message: string, ...args: unknown[]): void
  /** 写入错误消息。 */
  error(message: string, ...args: unknown[]): void
  /** 写入致命错误消息。 */
  fatal(message: string, ...args: unknown[]): void
  /** 记录捕获的异常。 */
  caught(message: string, error: unknown, ...args: unknown[]): void
  /** 记录一个结构化事件。 */
  event(name: string, payload?: LogContext): void
  /** 断言条件成立。 */
  check(condition: unknown, message: string, options?: LogErrorOptions): void
  /** 断言取到非空值并返回。 */
  ensure<T>(value: T, message: string, options?: LogErrorOptions): NonNullable<T>
  /** 抛出带分域的错误。 */
  fail(message: string, options?: LogErrorOptions): never
}

export class Logger implements ScopedLog {
  constructor(
    private readonly runtime: LogRuntime,
    readonly scope: string,
    private readonly context: LogContext = {}
  ) {}

  public child(scope: string, context: LogContext = {}): Logger {
    return new Logger(
      this.runtime,
      this.scope.trim() ? `${this.scope}:${scope}` : scope,
      mergeContext(this.context, context)
    )
  }

  public withContext(context: LogContext): Logger {
    return new Logger(this.runtime, this.scope, mergeContext(this.context, context))
  }

  public trace(message: string, ...args: unknown[]): void {
    this.write('trace', message, args)
  }

  public debug(message: string, ...args: unknown[]): void {
    this.write('debug', message, args)
  }

  public info(message: string, ...args: unknown[]): void {
    this.write('info', message, args)
  }

  public success(message: string, ...args: unknown[]): void {
    this.write('success', message, args)
  }

  public warn(message: string, ...args: unknown[]): void {
    this.write('warn', message, args)
  }

  public error(message: string, ...args: unknown[]): void {
    this.write('error', message, args)
  }

  public fatal(message: string, ...args: unknown[]): void {
    this.write('fatal', message, args)
  }

  public caught(message: string, error: unknown, ...args: unknown[]): void {
    this.runtime.writeMessage({
      level: 'error',
      scope: this.scope,
      message,
      args,
      context: this.context,
      error,
    })
  }

  public event(name: string, payload: LogContext = {}): void {
    this.runtime.writeEvent({
      scope: this.scope,
      name,
      payload,
      context: this.context,
    })
  }

  public check(condition: unknown, message: string, options: LogErrorOptions = {}): void {
    if (condition) return
    throw this.runtime.createAssertionError(
      this.scope,
      message,
      mergeErrorOptions(this.context, options)
    )
  }

  public ensure<T>(value: T, message: string, options: LogErrorOptions = {}): NonNullable<T> {
    if (isPresent(value)) return value

    throw this.runtime.createAssertionError(
      this.scope,
      message,
      mergeErrorOptions(this.context, options)
    )
  }

  public fail(message: string, options: LogErrorOptions = {}): never {
    throw this.runtime.createFailureError(
      this.scope,
      message,
      mergeErrorOptions(this.context, options)
    )
  }

  private write(level: LogLevel, message: string, args: unknown[]): void {
    this.runtime.writeMessage({
      level,
      scope: this.scope,
      message,
      args,
      context: this.context,
    })
  }
}
