import type {
  ModelDriver,
  ModelInputEstimate,
  ModelTurnDelta,
  ModelTurnRequest,
  ResolvedAgentModelRuntime,
} from '@velaros-ai/velaros/model'
import { createModelPool, type ModelPoolApi } from '@velaros-ai/velaros'
import { createAiSdkModelDriver, modelRequestDispatcher } from '@velaros-ai/velaros/model'

import type { ConversationContextCapacity } from './ConversationContextCapacity.js'

/**
 * 每个宿主复用一个连接池。即使助手跟随当前模型，也要独立绑定用途与上下文容量。
 * Velar Dev 同账号并发两路，后台整理和工作请求共享相同的并发预算。
 */
export class ConversationModelPool {
  private readonly pools = new Map<string, ModelPoolApi>()
  public bind(
    resolved: ResolvedAgentModelRuntime,
    sessionId: string,
    capacity: ConversationContextCapacity,
    purpose: 'work' | 'decision' | 'auxiliary'
  ): ModelDriver {
    const { model, providerId, modelRequestOptions } = resolved
    const pool =
      this.pools.get(providerId) ??
      createModelPool({ capacity: providerId === 'velar-dev' ? 2 : 4 })
    this.pools.set(providerId, pool)
    const driver = createAiSdkModelDriver({
      id: model.startsWith(providerId + '/') ? model : providerId + '/' + model,
      model: resolved.provider(model, {
        ...modelRequestOptions,
        ...(purpose === 'work' ? {} : { purpose }),
        runtimeContext: { ...modelRequestOptions?.runtimeContext, sessionId },
      }),
      limits: {
        contextTokens: capacity.contextTokens,
        outputTokens: capacity.outputTokens,
        inputTokens: capacity.inputTokens,
      },
    })
    return pool.bind(
      new ConversationModelDriver(driver, capacity, purpose === 'work' ? 'work' : 'maintenance')
    )
  }
}

/** 宿主的容量试探策略；请求编码和超限后的上下文重组由 Platform 负责。 */
export class ConversationModelDriver implements ModelDriver {
  public readonly dispatchAware = true
  public readonly nativeTools: boolean

  public constructor(
    private readonly driver: ModelDriver,
    public readonly limits: ConversationContextCapacity,
    private readonly mode: 'work' | 'maintenance' = 'work'
  ) {
    this.nativeTools = Boolean(driver.nativeTools)
  }

  public get id(): string {
    return this.driver.id
  }

  public estimate(request: ModelTurnRequest): Promise<ModelInputEstimate> {
    return this.driver.estimate(request)
  }

  public async *stream(
    request: ModelTurnRequest,
    signal: AbortSignal,
    beforeDispatch?: () => Promise<void>
  ): AsyncIterable<ModelTurnDelta> {
    // 超限会让底层估算器清空校准，提前保留这次请求实际使用的估算。
    const estimate = await this.driver.estimate(request)
    signal.throwIfAborted()
    for await (const delta of modelRequestDispatcher.stream(
      this.driver,
      request,
      signal,
      beforeDispatch
    )) {
      // 取消阻止后续内容进入任务，已收到的供应商用量仍交回原请求账本。
      if (delta.type !== 'usage') signal.throwIfAborted()
      if (
        delta.type === 'error' &&
        request.mode === this.mode &&
        this.limits.reject(delta, estimate.tokens)
      )
        // 带明确输入上限的超长提示也进入同一恢复路径。
        yield { type: 'error', code: 'context-limit', message: delta.message }
      else yield delta
    }
  }
}
