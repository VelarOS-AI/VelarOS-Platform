/**
 * 单个受管子进程：`ShellManagedProcess`。接口 `ManagedShellProcess`、登记表回调 `ShellManagedProcessHooks` 与收尾策略 `ShellManagedProcessLifecycleOptions` 都在本文件的类上方。
 * 由 `ShellProcessManager.manage` / `manageTerminal` 创建；从启动、退出、管道排空到有界终止都由它收尾，登记表通过 hooks 知道它的 pid 和收尾时刻。
 * 伪终端里的进程没有管道要等：退出就是收尾，其余规矩与子进程一样。
 */

import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'

import { isNumber } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import { TimerScope } from '@velaros-ai/core/utils/TimerScope'

import type { ShellTerminalProcess } from '../../contract/requires.js'
import type { ShellManagedProcessSource, ShellProcessCompletion } from '../../types/local.js'
import { signalNameOf, terminateProcessTree } from '../../utils/process.js'
import { ShellTuning } from '../../utils/tuning.js'

/** 一个受管进程，由 `ShellProcessManagerApi.manage` 或 `manageTerminal` 返回。 */
export interface ManagedShellProcess {
  /** 受管身份，形如 `managed:<uuid>`；后台任务靠它确认进程还是不是自己启动的那个。 */
  identity: string
  /** 进程号；子进程还没拉起来时没有。 */
  readonly pid: Optional<number>
  /** 等待伪终端握手产生有效 PID 并补登记；普通子进程仍由 spawn 事件确认。 */
  waitForTerminalStart(): Promise<void>
  /** 被管理的子进程本身；伪终端里的进程归宿主的伪终端，这里是 null。 */
  child: Nullable<ChildProcess>
  /** 进程彻底收尾时兑现，只兑现一次：退出且管道排空，或者期限到了放弃等待。 */
  completion: Promise<ShellProcessCompletion>
  /** 真实退出且输出管道关闭时兑现；有界 completion 的 unknown 不会提前兑现它。 */
  closing: Promise<ShellProcessCompletion>
  /** 收尾结果；还没收尾时是 null。 */
  result: Nullable<ShellProcessCompletion>
  /** 直接子进程是否已经退出。后代可能还占着管道，这时 result 仍可能是 null。 */
  exited: boolean
  /**
   * 请求终止并等结果：先发给定信号（默认 SIGTERM），宽限期后补 SIGKILL。
   * 返回 true 表示确认已退出且收尾完整；已经退出的进程直接按收尾结果回答。
   */
  stop: (signal?: NodeJS.Signals) => Promise<boolean>
}

/** 受管进程向登记表回报的两个时刻，由登记表在创建受管进程时给。 */
export interface ShellManagedProcessHooks {
  /** 子进程有了 pid（创建时或 spawn 事件时）就回报一次，登记表据此按 pid 登记。 */
  track: (managed: ManagedShellProcess) => void
  /** 进程收尾后回报，登记表据此清理过多的结束回执。 */
  onFinished: () => void
}

/** 接管子进程时的收尾策略。 */
export interface ShellManagedProcessLifecycleOptions {
  /** 按哪个平台终止进程树；缺省是当前进程的平台。 */
  platform?: NodeJS.Platform
  /** 超时毫秒数，到了就开始终止；不给就不限时。 */
  timeoutMs?: number
  /** 取消信号，触发后开始终止。 */
  abortSignal?: AbortSignal
  /** 直接子进程退出后，等后代放开管道的最长毫秒数；不给用 ShellTuning.process.drainTimeoutMs。 */
  drainTimeoutMs?: number
  /** 发出终止信号后，补发 SIGKILL 之前的宽限毫秒数；不给用 ShellTuning.process.terminateGraceMs。 */
  terminateGraceMs?: number
  /** 从开始终止到放弃等待、按 cleanupIncomplete 收尾的最长毫秒数；不给用 ShellTuning.process.terminationDeadlineMs。 */
  terminationDeadlineMs?: number
  /** 自定义终止方式；不给就按平台终止整棵进程树。 */
  terminate?: (signal: NodeJS.Signals) => Promise<boolean>
}

export class ShellManagedProcess implements ManagedShellProcess {
  public readonly identity = `managed:${randomUUID()}`
  public readonly child: Nullable<ChildProcess>
  public readonly completion: Promise<ShellProcessCompletion>
  public result: Nullable<ShellProcessCompletion> = null
  public exited = false
  private complete!: (result: ShellProcessCompletion) => void
  private timedOut = false
  private aborted = false
  private stopping = false
  private finished = false
  private closeObserved = false
  public readonly closing: Promise<ShellProcessCompletion>
  private confirmClosed!: (result: ShellProcessCompletion) => void
  private processError: Nullable<Error> = null
  private exitCode: Nullable<number> = null
  private signal: Nullable<string> = null
  private readonly terminal: Nullable<ShellTerminalProcess>
  private readonly timers = new TimerScope({ name: 'ManagedShellProcess' })
  private readonly platform: NodeJS.Platform
  private readonly options: ShellManagedProcessLifecycleOptions
  private readonly hooks: ShellManagedProcessHooks
  private readonly onAbort = (): void => {
    this.aborted = true
    // 终止式交接不允许旧程序的信号处理器在宽限期内继续写入。
    this.requestStop(this.options.abortSignal?.reason === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM')
  }

  constructor(
    source: ShellManagedProcessSource,
    options: ShellManagedProcessLifecycleOptions,
    hooks: ShellManagedProcessHooks
  ) {
    this.child = source.kind === 'child' ? source.child : null
    this.terminal = source.kind === 'terminal' ? source.terminal : null
    this.options = options
    this.hooks = hooks
    this.platform = options.platform ?? process.platform
    this.completion = new Promise<ShellProcessCompletion>((resolve) => {
      this.complete = resolve
    })
    this.closing = new Promise<ShellProcessCompletion>((resolve) => {
      this.confirmClosed = resolve
    })
    hooks.track(this)
    if (this.child) this.watchChild(this.child)
    if (this.terminal) this.watchTerminal(this.terminal)
    if (isNumber(options.timeoutMs))
      this.later(() => {
        this.timedOut = true
        this.requestStop()
      }, options.timeoutMs)
    if (options.abortSignal?.aborted) this.onAbort()
    else options.abortSignal?.addEventListener('abort', this.onAbort, { once: true })
  }

  public get pid(): Optional<number> {
    return this.terminal?.pid ?? this.child?.pid
  }

  public async waitForTerminalStart(): Promise<void> {
    if (!this.terminal) throw new AppError('INVARIANT', '只有伪终端需要等待终端启动握手。')
    const timers = new TimerScope({ name: 'ShellTerminalSpawn' })
    try {
      await timers.withTimeout(
        ShellTuning.process.spawnTimeoutMs,
        async (signal) => {
          for (;;) {
            signal.throwIfAborted()
            if (this.exited)
              throw new AppError('UNAVAILABLE', '伪终端在确认有效进程身份前已经退出。')
            const pid = this.pid
            if (!Number.isSafeInteger(pid) || !pid || pid < 1) {
              await timers.sleep(ShellTuning.process.spawnPollMs, { signal })
              continue
            }
            this.hooks.track(this)
            return
          }
        },
        {
          signal: this.options.abortSignal,
          timeoutMessage: '等待伪终端确认有效进程身份超时。',
        }
      )
    } finally {
      timers.dispose()
    }
  }

  public async stop(requestedSignal: NodeJS.Signals = 'SIGTERM'): Promise<boolean> {
    if (this.closeObserved) return true
    if (this.finished) {
      const retryTimers = new TimerScope({ name: 'ShellProcessStopRetry' })
      try {
        await retryTimers.withTimeout(
          this.options.terminationDeadlineMs ?? ShellTuning.process.terminationDeadlineMs,
          async () => {
            if (!this.exited) await this.terminate(requestedSignal)
            await this.closing
          }
        )
      } catch {
        // arch-guard:silent-catch-ok 重试结果只由已观察到的进程退出事实决定。
      } finally {
        retryTimers.dispose()
      }
      return this.closeObserved
    }
    this.requestStop(requestedSignal)
    await this.completion
    return this.closeObserved
  }

  /** 子进程：拉起来时补登记 pid；退出后等后代放开管道，stdio 都关了才算收尾。 */
  private watchChild(child: ChildProcess): void {
    child.once('spawn', () => this.hooks.track(this))
    child.once('exit', (code, exitSignal) => {
      this.exited = true
      this.exitCode = code
      this.signal = exitSignal
      // 根进程可能先于后代退出；只要后代仍存活，该进程组就仍由这里负责。
      if (this.platform !== 'win32' && child.pid)
        void terminateProcessTree(child.pid, 'SIGKILL', { platform: this.platform })
      // 后代进程可能在直接子进程退出后继续持有继承的管道句柄。
      this.later(
        () => this.finish(this.processError, true),
        this.options.drainTimeoutMs ?? ShellTuning.process.drainTimeoutMs
      )
    })
    child.once('close', (code, exitSignal) => {
      this.exited = true
      this.exitCode = code
      this.signal = exitSignal
      this.close()
    })
    child.on('error', (error) => {
      if (this.closeObserved) return
      this.processError = error
      if (!child.pid) this.exited = true
      this.requestStop()
    })
  }

  /** 伪终端里的进程：握手确认 PID 后登记，退出就是收尾；被信号杀掉时没有退出码，和子进程的口径一致。 */
  private watchTerminal(terminal: ShellTerminalProcess): void {
    terminal.onExit(({ exitCode, signal }) => {
      this.exited = true
      this.signal = signalNameOf(signal)
      this.exitCode = this.signal ? null : exitCode
      // 终端会话里的后台作业可能比会话首进程活得久，一并收掉。
      if (this.platform !== 'win32')
        void terminateProcessTree(terminal.pid, 'SIGKILL', { platform: this.platform })
      this.close()
    })
  }

  /** 真实 close 更新当前 owner 事实；已交付的有界 completion 保持当时的未知事实。 */
  private close(): void {
    this.closeObserved = true
    if (this.finished && this.result?.cleanupIncomplete) {
      this.result = {
        ...this.result,
        exitCode: this.exitCode,
        signal: this.signal,
        cleanupIncomplete: false,
      }
      this.hooks.onFinished()
    } else this.finish()
    this.confirmClosed(this.result!)
  }

  /** 有界收尾只兑现一次；未完成时保留输出管道，迟到的真实 close 才能确认资源已释放。 */
  private finish(spawnError: Nullable<Error> = this.processError, cleanupIncomplete = false): void {
    if (this.finished) return
    this.finished = true
    this.timers.dispose()
    this.options.abortSignal?.removeEventListener('abort', this.onAbort)
    this.child?.stdin?.destroy()
    if (cleanupIncomplete && this.child) {
      this.child.unref()
    }
    const result: ShellProcessCompletion = {
      exitCode: this.exitCode,
      signal: this.signal,
      timedOut: this.timedOut,
      aborted: this.aborted,
      spawnError,
      cleanupIncomplete,
    }
    this.result = result
    this.complete(result)
    this.hooks.onFinished()
  }

  /** 发起终止，只发一次：先发给定信号，宽限期后补 SIGKILL，终止期限到了仍没收尾就按 cleanupIncomplete 收尾。 */
  private requestStop(requestedSignal: NodeJS.Signals = 'SIGTERM'): void {
    if (this.stopping || this.finished) return
    this.stopping = true
    this.later(
      () => this.finish(this.processError, true),
      this.options.terminationDeadlineMs ?? ShellTuning.process.terminationDeadlineMs
    )
    void this.kill(requestedSignal)
    if (requestedSignal !== 'SIGKILL')
      this.later(() => {
        void this.kill('SIGKILL')
      }, this.options.terminateGraceMs ?? ShellTuning.process.terminateGraceMs)
  }

  /** 进程还在时发一次信号；失败不抛，结果交给 completion 如实反映。 */
  private async kill(requestedSignal: NodeJS.Signals): Promise<void> {
    if (this.exited || this.finished) return
    try {
      await this.terminate(requestedSignal)
    } catch {
      // arch-guard:silent-catch-ok 有界清理无法确认时，由 completion 返回 cleanupIncomplete。
    }
  }

  /** 宿主终端通过自己的 kill 释放原生资源；管道进程仍按平台终止进程树。 */
  private terminate(requestedSignal: NodeJS.Signals): Promise<unknown> {
    if (this.options.terminate) return this.options.terminate(requestedSignal)
    if (this.terminal) {
      // Windows PTY 不支持 POSIX 信号参数；真正退出仍由 onExit 确认。
      this.terminal.kill(this.platform === 'win32' ? undefined : requestedSignal)
      return Promise.resolve(true)
    }
    return terminateProcessTree(this.pid ?? 0, requestedSignal, { platform: this.platform })
  }

  /** 还没收尾时才排定一个延时动作。 */
  private later(callback: () => void, delay: number): void {
    if (!this.finished) this.timers.after(delay, callback)
  }
}
