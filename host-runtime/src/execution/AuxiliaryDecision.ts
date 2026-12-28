import type { SessionBriefRunApi, TaskModelReceipt } from '@velaros-ai/velaros'
import { Log } from '@velaros-ai/velaros/core'
import { randomUUID } from 'node:crypto'
import { AppError } from '@velaros-ai/velaros/core/error'
import {
  createProviderRequestCompiler,
  modelRequestDispatcher,
  type ModelDriver,
} from '@velaros-ai/velaros/model'
export type AuxiliaryModel = (signal: AbortSignal, purpose?: 'decision') => Promise<ModelDriver>

type Purpose = 'skill-capture' | 'task-decision' | 'task-repair' | 'environment-setup'
type Receipt = Pick<TaskModelReceipt, 'model' | 'durationMs' | 'usage'> & {
  purpose: Purpose
  finishReason: 'length' | 'stop' | null
}
export type AuxiliaryLedger = SessionBriefRunApi & {
  skipPreflight?: (
    reason: 'continuation' | 'inherited' | 'disabled' | 'unavailable'
  ) => Promise<void>
  recordAuxiliary?: (receipt: Receipt) => Promise<void>
}

export async function auxiliaryDecision(
  options: {
    language: 'zh' | 'en'
    model: AuxiliaryModel
    allowed: () => boolean
    ledger?: AuxiliaryLedger
    usage?: (tokens: number) => void
    meter?: (input: number, output: number, cached?: number) => void
  },
  origin: Purpose,
  instructions: string,
  material: string | ((budget: number) => string),
  signal: AbortSignal
): Promise<unknown> {
  signal.throwIfAborted()
  const driver = await options.model(signal, origin === 'skill-capture' ? undefined : 'decision')
  signal.throwIfAborted()
  if (!options.allowed()) return
  const compiler = createProviderRequestCompiler()
  const compile = (text: string) =>
    compiler.compileModelTurn(
      {
        promptLanguage: options.language,
        instructions,
        cacheKey: origin + (typeof material === 'string' ? '-v1-' : '-v3-') + options.language,
        mode: 'maintenance',
        background: 'brief',
        history: [],
        materials: [{ ref: 'workflow', origin, text, totalChars: text.length }],
        compiledPrompt: text,
        response: { type: 'text' },
        outputTokens: Math.min(driver.limits.outputTokens, 1024),
      },
      driver,
      512
    )
  // 本地估算失败只收缩可选材料，不截断当前输入，不额外派发。
  let compiled = await compile(typeof material === 'string' ? material : material(6200))
  if (typeof material === 'function')
    for (const budget of [2600, 900, 0]) {
      signal.throwIfAborted()
      if (compiled.okToSend || !options.allowed()) break
      compiled = await compile(material(budget))
    }
  signal.throwIfAborted()
  if (!compiled.okToSend || !options.allowed()) return
  let started: number | undefined
  let finishReason: Receipt['finishReason'] = null
  let usage: Receipt['usage'] = {
    coverage: 'unknown',
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
  }
  try {
    let answer = '',
      done = false
    for await (const delta of modelRequestDispatcher.stream(
      driver,
      {
        ...compiled.request,
        budgetRequestId: randomUUID(),
        backgroundTokens: compiled.estimate.tokens + compiled.request.outputTokens,
      },
      signal,
      async () => {
        signal.throwIfAborted()
        if (!options.allowed()) throw new AppError('PERMISSION', 'Auxiliary model disabled')
        started ??= performance.now()
      }
    )) {
      if (delta.type === 'usage') {
        usage = {
          coverage: 'known',
          inputTokens: delta.inputTokens,
          outputTokens: delta.outputTokens,
          cacheReadTokens: delta.cacheReadTokens ?? null,
          cacheWriteTokens: delta.cacheWriteTokens ?? null,
        }
        options.meter?.(delta.inputTokens, delta.outputTokens, delta.cacheReadTokens)
        options.usage?.((delta.inputTokens ?? 0) + (delta.outputTokens ?? 0))
        continue
      }
      if (delta.type === 'finish' && (delta.reason === 'stop' || delta.reason === 'length'))
        finishReason = delta.reason
      if (delta.type === 'reasoning' || delta.type === 'continuation') continue
      if (done) return
      if (delta.type === 'text') answer += delta.text
      else if (delta.type === 'finish' && delta.reason === 'stop') done = true
      else return
    }
    if (!done || signal.aborted) return
    return JSON.parse(answer)
  } finally {
    if (started !== undefined && options.ledger?.recordAuxiliary) {
      try {
        await options.ledger.recordAuxiliary({
          purpose: origin,
          model: driver.id,
          usage,
          finishReason,
          durationMs: performance.now() - started,
        })
      } catch (error) {
        Log.tag('AuxiliaryDecision').debug('Failed to record usage', error)
      }
    }
  }
}
