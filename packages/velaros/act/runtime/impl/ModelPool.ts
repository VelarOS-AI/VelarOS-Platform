import { Log } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import type { ModelTurnRequest, ModelTurnDelta } from '@velaros-ai/kernel'
import { modelRequestDispatcher, type ModelDriver } from '@velaros-ai/model'
import { ActRuntimeTuning } from '../utils/tuning.js'

/** 宿主持有的供应商并发池。不同会话、不同模型可共享同一计费账户。 */
export interface ModelPoolApi {
  /** 绑定已解析的模型，保留原始估算器和动态窗口。 */
  bind(driver: ModelDriver): ModelDriver
}

class ModelPool implements ModelPoolApi {
  private active = 0
  private resumeAt = 0
  private readonly queue: Array<() => void> = []
  private readonly optional = new Map<AbortController, ModelTurnRequest['background']>()

  constructor(private readonly capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1)
      throw new AppError('VALIDATION', '模型并发额度无效')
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

  private async *stream(
    driver: ModelDriver,
    request: ModelTurnRequest,
    signal: AbortSignal,
    dispatch?: () => Promise<void>
  ): AsyncIterable<ModelTurnDelta> {
    signal.throwIfAborted()
    const controller = request.background ? new AbortController() : undefined
    if (controller) {
      // 同步试占，始终留至少一个前台位置，后台没有排队资格。
      if (
        this.queue.length ||
        this.active + 1 >= this.capacity ||
        performance.now() < this.resumeAt
      )
        throw new AppError('UNAVAILABLE', '供应商没有可用后台额度')
      this.optional.set(controller, request.background)
      this.active++
    } else if (this.active < this.capacity) this.active++
    else {
      const candidates = [...this.optional].filter(([job]) => !job.signal.aborted)
      const victim = candidates.find(([, role]) => role === 'memory') ?? candidates.at(0)
      await new Promise<void>((resolve, reject) => {
        const start = () => {
          signal.removeEventListener('abort', cancel)
          resolve()
        }
        const cancel = () => {
          this.queue.splice(this.queue.indexOf(start), 1)
          reject(signal.reason)
        }
        this.queue.push(start)
        signal.addEventListener('abort', cancel, { once: true })
        victim?.[0].abort()
      })
    }
    const current = controller ? AbortSignal.any([signal, controller.signal]) : signal
    let sent = false
    let usage: Optional<Extract<ModelTurnDelta, { type: 'usage' }>>
    const start = performance.now()
    try {
      current.throwIfAborted()
      for await (const delta of modelRequestDispatcher.stream(
        driver,
        request,
        current,
        async () => {
          await dispatch?.()
          current.throwIfAborted()
          sent = true
        }
      )) {
        if (
          delta.type === 'error' &&
          delta.code === 'provider' &&
          (delta.httpStatus === 429 || delta.retryAfterMs)
        ) {
          const delay = delta.retryAfterMs ?? ActRuntimeTuning.backgroundCooldownMs
          if (Number.isFinite(delay))
            this.resumeAt = Math.max(this.resumeAt, performance.now() + delay)
        }
        if (delta.type === 'usage') usage = delta
        else current.throwIfAborted()
        yield delta
      }
      current.throwIfAborted()
    } finally {
      // 仅在底层流退出后交接位置。即使调用者提前放弃结果，也不能虚增额度。
      if (controller) this.optional.delete(controller)
      const next = this.queue.shift()
      if (next) next()
      else this.active--
      if (sent)
        Log.tag('ModelPool').debug('模型派发计量', {
          model: driver.id,
          role: request.background ?? request.mode,
          requestId: request.budgetRequestId,
          elapsedMs: Math.round(performance.now() - start),
          aborted: current.aborted,
          usage,
        })
    }
  }
}

/** 创建一个跨会话复用的模型并发池。 */
export function createModelPool(capacity: number): ModelPoolApi {
  return new ModelPool(capacity)
}
