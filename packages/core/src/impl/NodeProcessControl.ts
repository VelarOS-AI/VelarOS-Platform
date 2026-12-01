import { execFile } from 'node:child_process'
import { win32 } from 'node:path'

import { AppError } from '../error.js'
import { createPlatform } from '../platform/index.js'
import type {
  ProcessExitStatus,
  ProcessProbeResult,
  ProcessTreeSignalOptions,
} from '../types/process.js'
import { readErrnoCode } from '../utils/data/errors.js'
import { isPresent } from '../utils/data/typeGuards.js'

import { TimerScope } from './TimerScope.js'

/** Node 宿主用来向自有进程发信号和确认退出的控制接口。 */
export interface NodeProcessControlApi {
  /** 读取子进程的退出事实，包括退出码 0 和信号退出。 */
  hasExited(child: ProcessExitStatus): boolean
  /** 探测单个 PID，区分仍存在、找不到、权限不足和其他系统错误。 */
  probePid(pid: number): ProcessProbeResult
  /** 向已独立成组的 POSIX 子进程组同步发信号；进程组已不存在时返回 false。 */
  signalGroup(pid: number, signal: NodeJS.Signals): boolean
  /** 向调用方拥有的进程树发信号；返回 true 表示已发送，调用方可另行确认退出。 */
  signalTree(
    pid: number,
    signal?: NodeJS.Signals,
    options?: ProcessTreeSignalOptions
  ): Promise<boolean>
  /** 在给定时限内执行短命令，限制输出缓冲区的大小。 */
  runControlCommand(file: string, args: string[], timeoutMs?: number): Promise<string>
}

class NodeProcessControl implements NodeProcessControlApi {
  private static readonly controlTimeoutMs = 2_000
  private static readonly controlOutputBytes = 32 * 1024
  private static readonly controlWatchdogGraceMs = 100

  public hasExited(child: ProcessExitStatus): boolean {
    return isPresent(child.exitCode) || isPresent(child.signalCode)
  }

  public probePid(pid: number): ProcessProbeResult {
    if (!Number.isSafeInteger(pid) || pid <= 0)
      return { status: 'unknown', error: new AppError('VALIDATION', 'PID 必须是正整数。') }
    try {
      process.kill(pid, 0)
      return { status: 'present' }
    } catch (error) {
      const code = readErrnoCode(error)
      if (code === 'ESRCH') return { status: 'missing' }
      return { status: code === 'EPERM' ? 'denied' : 'unknown', error }
    }
  }

  public signalGroup(pid: number, signal: NodeJS.Signals): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
      return process.kill(-pid, signal)
    } catch (error) {
      if (readErrnoCode(error) === 'ESRCH') return false
      throw error
    }
  }

  public async signalTree(
    pid: number,
    signal: NodeJS.Signals = 'SIGTERM',
    options: ProcessTreeSignalOptions = {}
  ): Promise<boolean> {
    const platform = options.platform ?? process.platform
    if (platform !== 'win32') return this.signalGroup(pid, signal)
    const command = createPlatform({ platform }).getProcessTreeKillCommandSpec(pid, signal)
    if (!command) return false
    const systemRoot = process.env.SystemRoot || 'C:\\Windows'
    const executable = win32.join(systemRoot, 'System32', 'taskkill.exe')
    await this.runControlCommand(executable, command.args, options.timeoutMs)
    return true
  }

  public runControlCommand(
    file: string,
    args: string[],
    timeoutMs: number = NodeProcessControl.controlTimeoutMs
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const timers = new TimerScope({ name: 'NodeProcessControl' })
      const child = execFile(
        file,
        args,
        {
          encoding: 'utf8',
          timeout: timeoutMs,
          killSignal: 'SIGKILL',
          windowsHide: true,
          maxBuffer: NodeProcessControl.controlOutputBytes,
        },
        (error, stdout) => {
          timers.dispose()
          if (error) reject(error)
          else resolve(stdout)
        }
      )
      // execFile 的超时先到；看门狗为迟迟不关闭的输出管道兜底。
      timers.after(timeoutMs + NodeProcessControl.controlWatchdogGraceMs, () => {
        child.kill('SIGKILL')
        child.stdout?.destroy()
        child.stderr?.destroy()
        child.unref()
        reject(new AppError('TIMEOUT', '进程控制命令超过期限'))
        timers.dispose()
      })
    })
  }
}

export const nodeProcessControl: NodeProcessControlApi = new NodeProcessControl()
