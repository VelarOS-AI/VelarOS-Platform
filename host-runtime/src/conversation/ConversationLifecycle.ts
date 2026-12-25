import { AppError } from '@velaros-ai/velaros/core/error'
import type { ConversationInteractionBoard } from './ConversationInteractions.js'

/** 同一会话的控制串行执行，不同会话互不等待。活动运行决定交互卡与取消权的归属。 */
export class ConversationLifecycle<
  Run extends {
    controller: AbortController
    completed: Promise<void>
    handle?: { session: { cancel(): unknown } }
  },
> {
  private readonly runs = new Map<string, Run>()
  private readonly tails = new Map<string, Promise<unknown>>()
  private readonly boards = new WeakMap<Run, ConversationInteractionBoard>()
  private readonly deletions = new Map<string, Promise<void>>()

  public running(key: string): boolean {
    return this.runs.has(key)
  }
  public current(key: string): Run | undefined {
    return this.runs.get(key)
  }
  public begin(key: string, run: Run): void {
    if (this.runs.has(key) || this.deleting(key))
      throw new AppError('CONFLICT', 'Session already in use')
    this.runs.set(key, run)
  }
  public finish(key: string, run: Run): void {
    if (this.current(key) !== run) return
    this.boards.delete(run)
    this.runs.delete(key)
  }
  public bind(run: Run, board: ConversationInteractionBoard): void {
    this.boards.set(run, board)
  }
  public board(run: Run): ConversationInteractionBoard | undefined {
    return this.boards.get(run)
  }
  public deleting(key: string): boolean {
    return this.deletions.has(key)
  }
  /** 重叠删除共享一次清理，不能由较早的 finally 提前解禁会话。 */
  public remove(key: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.deletions.get(key)
    if (previous) return previous
    const pending = Promise.resolve()
      .then(operation)
      .finally(() => this.deletions.delete(key))
    this.deletions.set(key, pending)
    return pending
  }
  public async control<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key)
    const pending = Promise.allSettled(previous ? [previous] : []).then(operation)
    this.tails.set(key, pending)
    try {
      return await pending
    } finally {
      if (this.tails.get(key) === pending) this.tails.delete(key)
    }
  }
  public async drain(key?: string): Promise<void> {
    await Promise.allSettled(
      key === undefined
        ? [...this.tails.values(), ...this.deletions.values()]
        : [this.tails.get(key)]
    )
  }
  public async cancelAll(matches: (key: string) => boolean = () => true): Promise<void> {
    const runs = [...this.runs].filter(([key]) => matches(key)).map(([, run]) => run)
    const completed = Promise.allSettled(runs.map((run) => run.completed))
    for (const run of runs) {
      run.controller.abort()
      run.handle?.session.cancel()
    }
    await completed
  }
}
