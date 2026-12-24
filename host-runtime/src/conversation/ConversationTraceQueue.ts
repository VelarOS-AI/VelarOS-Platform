import { isEmpty, Log } from '@velaros-ai/velaros/core'
import { type TimerLease, TimerScope } from '@velaros-ai/velaros/core/utils/TimerScope'

/** 两次定时重读追踪至少隔多久，毫秒。 */
const RefreshIntervalMs = 1_000

/**
 * 一次运行里对回合追踪的读取。回合边界、定时重读与收尾都排进同一条队，一次读完再读下一次，卡片不会被
 * 较早的快照改回去。运行期间每秒问一次哪些回合要重读（执行中的当前回合、还有子任务在跑的回合），挨个
 * 重读；上一轮定时重读还在队里时不再叠加。
 */
export class ConversationTraceQueue {
  private tail: Promise<void> = Promise.resolve()
  private readonly timers = new TimerScope({ name: 'ConversationTraceQueue' })
  private refreshLease?: TimerLease
  private queued = false

  /** 单批失败只返回给本批调用方，不污染下一批。 */
  public constructor(
    private readonly project: (turnId: string, final: boolean) => Promise<void>,
    private readonly refresh?: (turnId: string, final: boolean) => Promise<void>
  ) {}

  /** 一批回合保序读取，运行级追补完成后兑现。 */
  public read(turnIds: readonly string[], final: boolean): Promise<void> {
    const batch = [...new Set(turnIds)]
    const operation = this.tail.then(async () => {
      for (const turnId of batch) await this.project(turnId, final)
      const lastTurnId = batch.at(-1)
      // 子任务和辅助用量属于整次运行；一批回合投影完只追补一次，避免按历史回合数放大全会话读取。
      if (lastTurnId) await this.refresh?.(lastTurnId, final)
    })
    this.tail = operation.catch(() => undefined)
    return operation
  }

  /** 开始定时重读 due 给出的回合，直到 stop；已经在定时时什么也不做。 */
  public watch(due: () => readonly string[]): void {
    this.refreshLease ??= this.timers.every(RefreshIntervalMs, () => {
      if (this.queued) return
      const turns = due()
      if (isEmpty(turns)) return
      this.queued = true
      void this.read(turns, false)
        .catch((error: unknown) => Log.tag('ConversationTrace').warn('定时追踪读取失败', { error }))
        .finally(() => {
          this.queued = false
        })
    })
  }

  /** 运行收尾：不再定时重读；已经排进队的读取照常读完。 */
  public stop(): void {
    this.refreshLease?.cancel()
    this.refreshLease = undefined
  }
}

/** 执行中回合、仍有脚本或子任务的回合一起读；收尾时总会再读最后一回合。 */
export class ConversationRunTraces extends ConversationTraceQueue {
  #last?: string
  #executing = false
  get lastTurn() {
    return this.#last
  }
  public constructor(
    private readonly boards: readonly { pendingTurns(): readonly string[] }[],
    project: (turnId: string, final: boolean) => Promise<void>,
    refresh: (turnId: string, final: boolean) => Promise<void>
  ) {
    super(project, refresh)
  }
  public start() {
    this.watch(() => this.#pending(this.#executing))
  }
  public state(status: string) {
    this.#executing = status === 'executing' || (this.#executing && status === 'waiting')
  }
  public turn(id: string) {
    const previous = this.#last
    this.#last = id
    return this.read(previous ? [previous, id] : [id], false)
  }
  public finish() {
    this.stop()
    return this.read(this.#pending(true), true)
  }
  #pending(includeLast: boolean) {
    return [
      ...(includeLast && this.#last ? [this.#last] : []),
      ...this.boards.flatMap((board) => board.pendingTurns()),
    ]
  }
}
