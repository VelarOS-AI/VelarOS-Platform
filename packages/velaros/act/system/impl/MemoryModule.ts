import { AppError } from '@velaros-ai/core/error'
import type { OperationModuleDefinition } from '@velaros-ai/kernel'

import { capabilityModules } from '../../runtime/impl/CapabilityModules.js'
import { hasErrorCode } from '../../runtime/utils/results.js'
import { SystemContract } from '../contract/constants.js'
import type { MemoryHost } from '../contract/requires.js'
import { VelarSystemMaterialsModule, VelarSystemMemoryModule } from '../contract/surface.js'

import type {
  SystemMaterialsOperationsApi,
  SystemMemoryOperationsApi,
} from './SystemMemoryOperations.js'
import { systemMemoryOperations } from './SystemMemoryOperations.js'

/** 长期记忆与任务原文使用独立合同。 */
export interface MemoryModuleApi {
  /** 用当前会话的宿主端口装配一个生成合同。 */
  create(host: MemoryHost, kind: 'materials' | 'memory'): OperationModuleDefinition
}

class MemoryModule implements MemoryModuleApi {
  public create(host: MemoryHost, kind: 'materials' | 'memory'): OperationModuleDefinition {
    if (kind === 'memory' && !host.longTermMemory)
      throw new AppError('VALIDATION', '长期记忆合同需要宿主作用域端口')
    const surface = kind === 'memory' ? VelarSystemMemoryModule : VelarSystemMaterialsModule
    return capabilityModules.create<SystemMemoryOperationsApi & SystemMaterialsOperationsApi>({
      surface,
      summary:
        kind === 'memory' ? '跨会话的偏好、约定和决定。' : '按引用查当前任务的原文和执行回执。',
      implementation: systemMemoryOperations,
      instanceId: `standard:${surface.specifier}`,
      generation: SystemContract.generation,
      context: (call) => {
        const sessionId = call.invocation.sessionId
        return {
          memory: host.programs(sessionId).memory,
          get longTerm() {
            return kind === 'memory' ? host.longTermMemory!.scope(sessionId) : undefined
          },
          invocationId: call.invocation.id,
          abortSignal: call.signal,
          recordEffect: call.recordEffect,
        }
      },
      // 这些拒绝都发生在校验或版本核对通过之前，没有写下任何东西
      withoutEffect: (error) =>
        hasErrorCode(error, [
          'VALIDATION',
          'CONFLICT',
          'PERMISSION',
          'NOT_FOUND',
          'MEMORY_INPUT',
          'SCOPE_MISMATCH',
          'WORKSPACE_CONFLICT',
          'WORKSPACE_LIMIT',
          'WORKSPACE_BUSY',
          'CONTEXT_CONFLICT',
          'MEMORY_REFERENCE_KIND',
          'VIEW_SCHEMA',
        ]),
    })
  }
}

/** 同一存储与 Kernel 上的记忆装配。 */
export const memoryModule: MemoryModuleApi = new MemoryModule()
