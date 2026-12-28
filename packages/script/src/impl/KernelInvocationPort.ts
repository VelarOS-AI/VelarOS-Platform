import { isNull, toNullable } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import type { ModuleBinding, OperationRuntimeApi } from '@velaros-ai/kernel'

import type {
  CodeCapabilityCall,
  CodeCapabilityOutcome,
  CodeCapabilityPort,
  KernelScriptSessionOptions,
} from '../contract/requires.js'
import { shapeOperationFailure } from '../utils/capability-failure.js'

/** 一次正式脚本的授权调用桥与静态挂载事实。 */
export interface KernelInvocationPortApi extends CodeCapabilityPort {
  /** 当前可达 import 闭包内已经授权的挂载。 */
  dependencies(): readonly ModuleBinding[]
}

export class KernelInvocationPort implements KernelInvocationPortApi {
  private readonly bindings = new Map<string, ModuleBinding>()
  private readonly operations: Readonly<Record<string, readonly string[]>>
  private readonly runtime: OperationRuntimeApi
  private readonly sessionId: string
  private readonly executionId: string
  private calls = 0
  private readonly imported: ReadonlySet<string>
  private readonly mode: 'execute' | 'observe'

  public constructor(options: KernelScriptSessionOptions, imported: ReadonlySet<string>) {
    this.imported = imported
    this.mode = options.mode ?? 'execute'
    this.runtime = options.runtime
    this.sessionId = options.sessionId
    this.executionId = options.executionId
    const operations: Record<string, readonly string[]> = Object.create(null)
    let offset: Nullable<number> = 0
    while (!isNull(offset)) {
      const page = this.runtime.list({ offset })
      for (const item of page.items) {
        const id = item.binding.moduleId
        if (options.runner.environment !== 'node' && !imported.has(id)) continue
        if (options.allowedModules && !options.allowedModules.includes(id)) continue
        this.bindings.set(id, this.runtime.bind(this.sessionId, id))
        operations[id] = Object.freeze([...item.operations])
      }
      offset = page.nextOffset
    }
    this.operations = Object.freeze(operations)
  }

  public listOperations(): Readonly<Record<string, readonly string[]>> {
    return this.operations
  }

  /** 当前程序实际 import 范围内的授权挂载；不会派发操作。 */
  public dependencies(): readonly ModuleBinding[] {
    return [...this.bindings.values()].filter(
      (binding) =>
        this.imported.has(binding.moduleId) || this.imported.has(`velaros:${binding.moduleId}`)
    )
  }

  public async invoke(
    call: CodeCapabilityCall,
    signal?: AbortSignal
  ): Promise<CodeCapabilityOutcome> {
    try {
      const binding = this.bindings.get(call.namespace)
      if (!binding) throw new AppError('NOT_FOUND', `Missing module binding: ${call.namespace}`)
      const receipt = await this.runtime.invoke(
        {
          mode: this.mode,
          id: `${this.executionId}:${++this.calls}`,
          sessionId: this.sessionId,
          executionId: this.executionId,
          binding,
          operation: call.operation,
          input: toNullable(call.input),
        },
        signal
      )
      return receipt.error
        ? {
            attachments: receipt.attachments,
            error: {
              code: receipt.error.code,
              message: `${receipt.error.message} (call ${receipt.invocation.id}, effect ${receipt.effect})`,
            },
          }
        : { value: receipt.value, attachments: receipt.attachments }
    } catch (error) {
      return { error: shapeOperationFailure(error) }
    }
  }
}
