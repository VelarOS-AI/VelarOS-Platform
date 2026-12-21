import { isUndefined } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import type { MemoryScopePort } from '@velaros-ai/velaros/memory'

import { MemoryRecallLimits } from '../contract/constants.js'
import type { SessionMemoryPort, SystemMemoryOperationContext } from '../contract/requires.js'
import type {
  MemoryChangeReceipt,
  MemoryContent,
  MemoryPage,
  MemoryQuery,
  MemoryReadInput,
  MemoryReleaseInput,
  MemoryRetention,
  MemoryScopeKind,
  RecalledMemories,
  RecallMemoryInput,
  RemoveMemoryInput,
  SaveMemoryInput,
} from '../types/memory.js'
import {
  memoryId,
  memoryReference,
  memoryText,
  rankMemories,
  scopePort,
  sessionMemoryPort,
  writeEffect,
} from '../utils/memory-access.js'
import { assembledPort } from '../utils/ports.js'

/** @AgentView 当前任务的原文与回执。通过已经给出的引用定向读取。 */
export interface SystemMaterialsOperationsApi {
  /** @AgentView 按种类和标题查原文目录。仅在需要找引用时使用。
   * @OperationEffect none
   */
  list(input: MemoryQuery, ctx: SystemMemoryOperationContext): Promise<MemoryPage>
  /** @AgentView 按回执或材料引用分页读原文。读取不会重跑操作。
   * @OperationEffect none
   */
  read(input: MemoryReadInput, ctx: SystemMemoryOperationContext): Promise<MemoryContent>
  /** @AgentView 结果已经替代且仍占用展示预算时，停止它的自动展示。原文仍可读取。
   * @OperationEffect write
   * @OperationModes execute
   */
  release(input: MemoryReleaseInput, ctx: SystemMemoryOperationContext): Promise<MemoryRetention>
}

/** @AgentView 用同一个入口查找和维护跨会话复用的记忆。归属和提供方由宿主授权。 */
export interface SystemMemoryOperationsApi {
  /** @AgentView 本轮依赖以往偏好、约定或决定时，按主题召回。
   * @OperationEffect none
   */
  recall(input: RecallMemoryInput, ctx: SystemMemoryOperationContext): Promise<RecalledMemories>
  /** @AgentView 用户明确要求记住或更新时保存。以回执状态确认。
   * @OperationEffect write
   * @OperationModes execute
   */
  save(input: SaveMemoryInput, ctx: SystemMemoryOperationContext): Promise<MemoryChangeReceipt>
  /** @AgentView 用户要求忘记时删除对应条目。
   * @OperationEffect write
   * @OperationModes execute
   */
  remove(input: RemoveMemoryInput, ctx: SystemMemoryOperationContext): Promise<MemoryChangeReceipt>
}

export class SystemMemoryOperations
  implements SystemMemoryOperationsApi, SystemMaterialsOperationsApi
{
  public async list(input: MemoryQuery, ctx: SystemMemoryOperationContext): Promise<MemoryPage> {
    ctx.abortSignal.throwIfAborted()
    return ctx.memory.catalog(input, ctx.abortSignal)
  }

  public async read(
    input: MemoryReadInput,
    ctx: SystemMemoryOperationContext
  ): Promise<MemoryContent> {
    ctx.abortSignal.throwIfAborted()
    const page = await ctx.memory.readMaterial(
      input.ref,
      input.offset,
      input.limit,
      ctx.abortSignal,
      input.pointer,
      input.invocation
    )
    if (!isUndefined(input.pointer) && page.pointer !== input.pointer)
      throw new AppError('UNAVAILABLE', '当前宿主不支持材料字段召回')
    if (!isUndefined(input.invocation) && page.invocation !== input.invocation)
      throw new AppError('UNAVAILABLE', '当前宿主不支持失败执行的调用回执召回')
    return page
  }

  public async release(
    input: MemoryReleaseInput,
    ctx: SystemMemoryOperationContext
  ): Promise<MemoryRetention> {
    ctx.abortSignal.throwIfAborted()
    return ctx.memory.retainMaterial(input.ref, null, ctx.abortSignal)
  }

  public async recall(
    input: RecallMemoryInput,
    ctx: SystemMemoryOperationContext
  ): Promise<RecalledMemories> {
    const query = memoryText(input.query, MemoryRecallLimits.queryChars)
    const access = assembledPort(ctx.longTerm, '长期记忆')
    const scopes = Object.entries(access.scopes) as Array<
      [MemoryScopeKind, SessionMemoryPort | MemoryScopePort]
    >
    const selected =
      input.scope !== undefined
        ? [[input.scope, scopePort(access, input.scope)] as const]
        : scopes.filter(
            ([, port]) => scopes.length === 1 || !sessionMemoryPort(port).explicitRecall
          )
    selected.sort(
      ([left], [right]) => Number(right === access.primary) - Number(left === access.primary)
    )
    ctx.abortSignal.throwIfAborted()
    const results = await Promise.allSettled(
      selected.map(async ([scope, port]) => {
        const records = await sessionMemoryPort(port).recall(query, ctx.abortSignal)
        return records.map(({ id, text }) => ({ id: memoryId(scope, id), text, scope }))
      })
    )
    ctx.abortSignal.throwIfAborted()
    const successful = results.filter((result) => result.status === 'fulfilled')
    return {
      status:
        successful.length === 0
          ? 'unavailable'
          : successful.length === results.length
            ? 'completed'
            : 'partial',
      items: rankMemories(
        query,
        successful.map(({ value }) => value)
      ),
    }
  }

  public async save(
    input: SaveMemoryInput,
    ctx: SystemMemoryOperationContext
  ): Promise<MemoryChangeReceipt> {
    const access = assembledPort(ctx.longTerm, '长期记忆')
    const text = memoryText(input.text, MemoryRecallLimits.textChars)
    const reference = input.id === undefined ? undefined : memoryReference(input.id)
    if (reference && input.scope && input.scope !== reference.scope)
      throw new AppError('VALIDATION', '更新记忆时不能更改归属')
    const scope =
      reference?.scope ??
      input.scope ??
      (Object.keys(access.scopes).length === 1 ? access.primary : null)
    if (!scope) throw new AppError('VALIDATION', '请明确指定要保存的记忆归属 scope')
    const receipt = await scopePort(access, scope).save(
      { text, id: reference?.id, requestId: ctx.invocationId },
      ctx.abortSignal
    )
    ctx.recordEffect(writeEffect(receipt))
    return { ...receipt, id: receipt.id === undefined ? undefined : memoryId(scope, receipt.id) }
  }

  public async remove(
    input: RemoveMemoryInput,
    ctx: SystemMemoryOperationContext
  ): Promise<MemoryChangeReceipt> {
    const access = assembledPort(ctx.longTerm, '长期记忆')
    const { scope, id } = memoryReference(input.id)
    const receipt = await scopePort(access, scope).remove(id, ctx.abortSignal)
    ctx.recordEffect(writeEffect(receipt))
    return { ...receipt, id: receipt.id === undefined ? undefined : memoryId(scope, receipt.id) }
  }
}

export const systemMemoryOperations: SystemMemoryOperationsApi & SystemMaterialsOperationsApi =
  new SystemMemoryOperations()
