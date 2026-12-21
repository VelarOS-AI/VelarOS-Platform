import { Log } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import { TimerScope } from '@velaros-ai/core/utils/TimerScope'
import type { ModelTurnRequest, ModelTurnDelta } from '@velaros-ai/kernel'
import { modelRequestDispatcher, type ModelDriver } from '@velaros-ai/model'
import type { ModelPoolOptions } from '../contract/requires.js'
import type { ModelPoolSnapshot } from '../types/model-budget.js'
import { ActRuntimeTuning, ModelPoolLimits } from '../utils/tuning.js'

/** 同一供应商的所有主辅驱动共享物理位置、后台预算和限流冷却。 */
export interface ModelPoolApi {
  /** 绑定驱动，不共享响应或会话内容。 */
  bind(driver: ModelDriver): ModelDriver
  /** 只读调度计数，供宿主核对。 */
  snapshot(): ModelPoolSnapshot
}

class ModelPool implements ModelPoolApi {
  /** 同级保持到达次序，进度没有排队资格。 */
  private static readonly priorityByRole = {
    routing: 0,
    division: 0,
    history: 1,
    brief: 2,
    memory: 3,
    progress: 4,
  } as const
  private static readonly waitByRole = {
    routing: ModelPoolLimits.decisionWaitMs,
    division: ModelPoolLimits.decisionWaitMs,
    history: ModelPoolLimits.historyWaitMs,
    brief: ModelPoolLimits.briefWaitMs,
    memory: ModelPoolLimits.memoryWaitMs,
    progress: 0,
  } as const

  private scheduled = false
  private active = 0
  private resumeAt = 0
  private skipped = 0
  private preempted = 0
  private readonly queue: Array<() => void> = []
  private readonly optional = new Map<AbortController, number>()
  private readonly waiting: Array<{ priority: number; start: () => void; cancel: () => void }> = []
  private readonly charges = new Set<{
    expires: number
    tokens: number
    cache: number
    low: boolean
  }>()
  private readonly capacity: number
  private readonly calls: number
  private readonly tokens: number
  private readonly timers = new TimerScope({ name: 'ModelPool' })

  constructor(options: ModelPoolOptions) {
    this.capacity = options.capacity
    this.calls = options.callsPerMinute ?? ModelPoolLimits.calls
    this.tokens = options.tokensPerMinute ?? ModelPoolLimits.tokens
    if (![this.capacity, this.calls, this.tokens].every((n) => Number.isSafeInteger(n) && n > 0))
      throw new AppError('VALIDATION', '模型并发或后台预算无效')
  }

  public bind(driver: ModelDriver): ModelDriver {
    return {
      id: driver.id,
      nativeTools: driver.nativeTools,
      dispatchAware: true,
      get limits() {
        return driver.limits
      },
      estimate: (request) => driver.estimate(request),
      stream: (request, signal, dispatch) => this.stream(driver, request, signal, dispatch),
    }
  }

  /** 已派发但没有用量时保留整笔预留。仍在流式返回的请求不因跨窗口而释放。 */
  private totals() {
    const now = performance.now()
    let calls = 0,
      tokens = 0,
      lowCalls = 0,
      lowTokens = 0,
      cacheReadTokens = 0
    for (const item of this.charges) {
      if (item.expires <= now) {
        this.charges.delete(item)
        continue
      }
      calls++
      tokens += item.tokens
      cacheReadTokens += item.cache
      if (item.low) {
        lowCalls++
        lowTokens += item.tokens
      }
    }
    return { calls, tokens, lowCalls, lowTokens, cacheReadTokens }
  }

  public snapshot() {
    const { calls, tokens, cacheReadTokens } = this.totals()
    return {
      active: this.active,
      activeBackground: this.optional.size,
      waiting: this.queue.length,
      waitingBackground: this.waiting.length,
      calls,
      tokens,
      cacheReadTokens,
      skipped: this.skipped,
      preempted: this.preempted,
      cooldownMs: Math.max(0, this.resumeAt - performance.now()),
    }
  }

  /** 前台排满时只撤销最低优先级的后台流，底层退出以后才能转让位置。 */
  private async foreground(signal: AbortSignal) {
    if (this.active < this.capacity) {
      this.active++
      return
    }
    const victim = [...this.optional]
      .filter(([job]) => !job.signal.aborted)
      .sort((a, b) => b[1] - a[1])[0]
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        signal.removeEventListener('abort', cancel)
        this.active++
        resolve()
      }
      const cancel = () => {
        this.queue.splice(this.queue.indexOf(start), 1)
        reject(signal.reason)
      }
      this.queue.push(start)
      signal.addEventListener('abort', cancel, { once: true })
      if (victim) {
        this.preempted++
        victim[0].abort()
      }
    })
  }

  /** 真实释放后才唤醒排队者。预算不足的请求不阻挡下一项。 */
  private drain() {
    while (this.active < this.capacity && this.queue.length) this.queue.shift()!()
    while (
      this.active < this.capacity &&
      this.optional.size < this.capacity - 1 &&
      this.waiting.length
    )
      this.waiting.shift()!.start()
    while (this.waiting.at(-1)?.priority === ModelPool.priorityByRole.progress)
      this.waiting.at(-1)!.cancel()
  }

  /** 排队不占计量额度。出队和试占在同一同步段内完成。 */
  private async background(
    role: NonNullable<ModelTurnRequest['background']>,
    tokens: number,
    signal: AbortSignal
  ) {
    const priority = ModelPool.priorityByRole[role]
    const wait = ModelPool.waitByRole[role]
    const low = priority > ModelPool.priorityByRole.history
    const controller = new AbortController()
    const charge = { expires: Infinity, tokens, cache: 0, low }
    const unavailable = () => {
      this.skipped++
      return new AppError('UNAVAILABLE', '供应商后台队列或预算不可用')
    }
    const reserve = () => {
      const used = this.totals()
      if (
        performance.now() < this.resumeAt ||
        used.calls >= this.calls ||
        used.tokens + tokens > this.tokens ||
        (low &&
          (used.lowCalls >= Math.ceil(this.calls * ModelPoolLimits.optionalShare) ||
            used.lowTokens + tokens > Math.ceil(this.tokens * ModelPoolLimits.optionalShare)))
      )
        return false
      this.active++
      this.charges.add(charge)
      this.optional.set(controller, priority)
      return true
    }
    if (this.capacity === 1 || performance.now() < this.resumeAt) throw unavailable()
    // 同轮接纳先比较优先级，避免先到的低价值更新占用即将到来的分工位置。
    if (this.waiting.length >= ModelPoolLimits.pending) {
      if (this.waiting.at(-1)!.priority <= priority) throw unavailable()
      this.waiting.at(-1)!.cancel()
    }
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        timer?.cancel()
        signal.removeEventListener('abort', cancel)
      }
      const start = () => {
        cleanup()
        if (reserve()) resolve()
        else reject(unavailable())
      }
      const cancel = () => {
        cleanup()
        this.waiting.splice(this.waiting.indexOf(entry), 1)
        reject(signal.aborted ? signal.reason : unavailable())
      }
      const entry = { priority, start, cancel }
      const timer = wait ? this.timers.after(wait, cancel) : undefined
      signal.addEventListener('abort', cancel, { once: true })
      this.waiting.push(entry)
      this.waiting.sort((a, b) => a.priority - b.priority)
      if (!this.scheduled) {
        this.scheduled = true
        queueMicrotask(() => {
          this.scheduled = false
          this.drain()
        })
      }
    })
    return { charge, controller }
  }

  private async *stream(
    driver: ModelDriver,
    request: ModelTurnRequest,
    signal: AbortSignal,
    dispatch?: () => Promise<void>
  ): AsyncIterable<ModelTurnDelta> {
    signal.throwIfAborted()
    const start = performance.now()
    const role = request.background
    const tokens = request.backgroundTokens
    if (role && (!Number.isSafeInteger(tokens) || !tokens || tokens < 1))
      throw new AppError('VALIDATION', '后台请求缺少编译预算')
    const lease = role ? await this.background(role, tokens!, signal) : undefined
    if (!lease) await this.foreground(signal)
    const current = lease ? AbortSignal.any([signal, lease.controller.signal]) : signal
    const admitted = performance.now()
    let sent = false
    let usage: Optional<Extract<ModelTurnDelta, { type: 'usage' }>>
    try {
      current.throwIfAborted()
      for await (const delta of modelRequestDispatcher.stream(
        driver,
        request,
        current,
        async () => {
          current.throwIfAborted()
          await dispatch?.()
          sent = true
          current.throwIfAborted()
        }
      )) {
        if (
          delta.type === 'error' &&
          delta.code === 'provider' &&
          (delta.httpStatus === 429 || delta.retryAfterMs)
        ) {
          const delay =
            delta.httpStatus === 429
              ? Math.max(ActRuntimeTuning.backgroundCooldownMs, delta.retryAfterMs ?? 0)
              : (delta.retryAfterMs ?? ActRuntimeTuning.backgroundCooldownMs)
          if (Number.isFinite(delay) && delay > 0) {
            this.resumeAt = Math.max(this.resumeAt, performance.now() + delay)
            for (const item of [...this.waiting]) item.cancel()
          }
        }
        if (delta.type === 'usage') usage = delta
        else current.throwIfAborted()
        yield delta
      }
      current.throwIfAborted()
    } finally {
      if (lease) {
        this.optional.delete(lease.controller)
        if (!sent) this.charges.delete(lease.charge)
        else {
          lease.charge.expires = performance.now() + ModelPoolLimits.windowMs
          if (usage) {
            lease.charge.tokens = usage.inputTokens + usage.outputTokens
            lease.charge.cache = usage.cacheReadTokens ?? 0
          }
        }
      }
      this.active--
      this.drain()
      if (sent)
        Log.tag('ModelPool').debug('模型派发计量', {
          model: driver.id,
          role: role ?? request.mode,
          requestId: request.budgetRequestId,
          queueMs: Math.round(admitted - start),
          elapsedMs: Math.round(performance.now() - admitted),
          aborted: current.aborted,
          usage,
        })
    }
  }
}

/** 创建一个跨会话复用的供应商调度池。 */
export function createModelPool(options: ModelPoolOptions): ModelPoolApi {
  return new ModelPool(options)
}
