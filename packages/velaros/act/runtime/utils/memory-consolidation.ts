// 后台整理复用模型驱动、请求编译与生成合同，材料来自已完成任务。
import type { ContextRef } from '@velaros-ai/context'
import { toNullable } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import {
  type ModelHistoryMessage,
  modelRequestEncoder,
  type ModelToolCall,
  type ModelToolResult,
} from '@velaros-ai/kernel'
import { createProviderRequestCompiler, modelRequestDispatcher } from '@velaros-ai/model'
import { type MemorySaveInput, VelarMemoryModule } from '@velaros-ai/velaros/memory'

import type { VelarContextMaterialsModule } from '../../system/contract/surface.js'
import { MemoryConsolidationLimits, VelarosRunLimits } from '../contract/constants.js'
import type { MemoryConsolidationOptions } from '../contract/requires.js'
import type { MemoryConsolidationResult } from '../types/memory.js'

import { contextMaterialInput } from './context-materials.js'
import { prompt } from './prompts.generated.js'

/** 按固定材料范围执行有限轮次的知识整理。 */
export async function collectMemory(
  options: MemoryConsolidationOptions,
  signal: AbortSignal,
  materials: typeof VelarContextMaterialsModule
): Promise<MemoryConsolidationResult> {
  const definitions = {
    list: materials.operations.list,
    read: materials.operations.read,
    save: VelarMemoryModule.operations.save,
    submit: materials.operations.submit,
  }
  const existing = await options.memory.list(signal)
  const memories = new Map<string, MemorySaveInput>()
  let history: ModelHistoryMessage[] = []
  let remaining: number = MemoryConsolidationLimits.readChars
  for (let round = 0; round < MemoryConsolidationLimits.modelCalls; round++) {
    signal.throwIfAborted()
    const final = round === MemoryConsolidationLimits.modelCalls - 1 || remaining <= 0
    const material = JSON.stringify({ task: options.task, existing, final, remaining })
    const compiled = await createProviderRequestCompiler().compileModelTurn(
      {
        promptLanguage: options.promptLanguage,
        instructions: prompt(
          options.promptLanguage,
          'maintenance.knowledge.worker',
          final ? prompt(options.promptLanguage, 'maintenance.knowledge.final') : ''
        ),
        history,
        materials: [
          {
            ref: options.task.taskId,
            origin: 'memory-consolidation',
            text: material,
            totalChars: material.length,
          },
        ],
        response: {
          type: 'tools',
          tools: Object.entries(definitions).map(([name, definition]) => ({
            name,
            description: definition.summary,
            schema: contextMaterialInput(definition.input),
          })),
        },
        mode: 'maintenance',
        outputTokens: Math.min(
          MemoryConsolidationLimits.outputTokens,
          options.model.limits.outputTokens
        ),
      },
      options.model,
      VelarosRunLimits.safetyTokens
    )
    if (!compiled.okToSend) throw new AppError('LIMIT', '记忆整理材料超过模型窗口')
    const calls: ModelToolCall[] = []
    let text = ''
    let finished = false
    for await (const delta of modelRequestDispatcher.stream(
      options.model,
      compiled.request,
      signal
    )) {
      signal.throwIfAborted()
      if (delta.type === 'tool-call') calls.push(delta.value)
      else if (delta.type === 'text') text += delta.text
      else if (delta.type === 'finish') finished = delta.reason === 'stop'
      else if (delta.type === 'error') throw new AppError('MODEL_PROVIDER', delta.message)
    }
    if (!finished || calls.length > MemoryConsolidationLimits.calls)
      throw new AppError('PROTOCOL', '记忆整理响应未完整结束或操作过多')
    const results: ModelToolResult[] = []
    for (const call of calls) {
      signal.throwIfAborted()
      const name = call.name as keyof typeof definitions
      if (!Object.hasOwn(definitions, name)) throw new AppError('PROTOCOL', '未知记忆整理操作')
      const input = modelRequestEncoder.output(
        { type: 'json', name, description: '', schema: definitions[name].input },
        call.input
      )
      let output: unknown
      if (name === 'submit') {
        const patch = input as { summary: string }
        return { memories: [...memories.values()], summary: patch.summary }
      }
      if (name === 'save') {
        const candidate = input as MemorySaveInput
        if (!memories.has(candidate.id) && memories.size >= MemoryConsolidationLimits.memories)
          throw new AppError('LIMIT', '记忆主题数量超限')
        const previous = existing.find((entry) => entry.id === candidate.id)
        memories.set(candidate.id, {
          ...candidate,
          expectedRevision: toNullable(previous?.revision),
        })
        output = { staged: true, id: candidate.id }
      } else {
        if (final) throw new AppError('LIMIT', '记忆整理已进入收尾')
        if (name === 'list') {
          const query = input as { after?: number }
          const items = await options.source.taskMaterials(options.task, query.after)
          output = { items, nextAfter: toNullable(items.at(-1)?.sequence) }
        } else {
          const query = input as { ref: ContextRef; offset?: number; limit?: number }
          output = await options.source.readTaskMaterial(
            options.task,
            query.ref,
            query.offset,
            Math.min(query.limit ?? remaining, remaining)
          )
        }
        const size = JSON.stringify(output).length
        if (size > remaining) output = { exhausted: true, message: '材料预算不足，请提交已有结论' }
        remaining = Math.max(0, remaining - size)
      }
      results.push({ id: call.id, name: call.name, output })
    }
    history = [
      ...modelRequestEncoder.messages(compiled.request),
      { role: 'assistant', content: text, toolExchange: { text, calls, results } },
    ]
  }
  throw new AppError('LIMIT', '记忆整理轮次已耗尽')
}
