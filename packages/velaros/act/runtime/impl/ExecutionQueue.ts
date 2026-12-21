import { AppError } from '@velaros-ai/core/error'

import type { NativeExecutionControl } from '../types/native-tools.js'
import type { ExecutionTicket, ScriptProtocolSubmission } from '../types/program.js'

/** 每个会话独立的执行排队与停止入口。批次发布前检查容量，发布后才持有取消权。 */
export interface ExecutionQueueApi {
  /** 发布前按通道核对整个批次容量。 */
  check(executions: ScriptProtocolSubmission['executions']): void
  /** 登记已发布执行的通道和独立取消信号。 */
  register(id: string, control?: NativeExecutionControl): AbortController
  /** 只返回尚未收束的作业控制器。 */
  controller(id: string): Optional<AbortController>
  /** 按通道顺序获取执行槽，排队期间可取消。 */
  acquire(id: string, signal: AbortSignal): Promise<void>
  /** 在程序退出和日志刷盘后移交槽位。 */
  release(id: string): void
  /** 移除队列登记，重复收尾不会多次归还槽位。 */
  finish(id: string): void
}

export class ExecutionQueue implements ExecutionQueueApi {
  private readonly jobs = new Map<string, ExecutionTicket>()
  private readonly pending = {
    program: new Map<string, () => void>(),
    control: new Map<string, () => void>(),
  }
  private readonly running = { program: 0, control: 0 }
  public constructor(private readonly limits: { concurrency: number; maxBlocks: number }) {}

  public check(executions: ScriptProtocolSubmission['executions']): void {
    const waits = executions.filter((item) => item.control?.kind === 'wait')
    const waiting = [...this.jobs.values()].filter((job) => job.lane === 'wait').length
    if (waiting + waits.length > 1)
      throw new AppError('SCRIPT_QUEUE_LIMIT', '当前已有执行等待，请等待其结果或控制原执行')
    if (
      this.jobs.size - waiting + executions.length - waits.length >
      this.limits.maxBlocks + (executions.length === 1 && executions[0].control ? 1 : 0)
    )
      throw new AppError('SCRIPT_QUEUE_LIMIT', '后台队列已达到本会话上限，先等待已有任务')
  }

  public register(id: string, control?: NativeExecutionControl): AbortController {
    const controller = new AbortController()
    this.jobs.set(id, {
      lane: control?.kind === 'wait' ? 'wait' : control ? 'control' : 'program',
      controller,
      acquired: false,
      settled: false,
    })
    return controller
  }

  public controller(id: string) {
    const job = this.jobs.get(id)
    return job?.settled ? undefined : job?.controller
  }

  /** 按通道 FIFO 直接移交空位，取消只从对应等待队列摘除，不唤醒其他通道。 */
  public async acquire(id: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const ticket = this.jobs.get(id)!
    const { lane } = ticket
    if (lane === 'wait') return
    const capacity = lane === 'control' ? 1 : this.limits.concurrency
    if (this.running[lane] >= capacity) {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          this.pending[lane].delete(id)
          reject(signal.reason ?? new AppError('CANCELLED', '排队已取消'))
        }
        this.pending[lane].set(id, () => {
          this.pending[lane].delete(id)
          signal.removeEventListener('abort', cancel)
          ticket.acquired = true
          resolve()
        })
        signal.addEventListener('abort', cancel, { once: true })
        if (signal.aborted) cancel()
      })
      signal.throwIfAborted()
      return
    }
    this.running[lane]++
    ticket.acquired = true
  }

  /** 进程和日志收束后移交槽位，批次落盘前仍占用队列名额。 */
  public release(id: string): void {
    const job = this.jobs.get(id)
    if (!job || job.settled) return
    job.settled = true
    if (job.lane === 'wait' || !job.acquired) return
    const next = this.pending[job.lane].values().next()
    if (next.done) this.running[job.lane]--
    else next.value()
  }
  public finish(id: string): void {
    this.release(id)
    this.jobs.delete(id)
  }
}
