import { randomUUID } from 'node:crypto'
import { AppError } from '@velaros-ai/velaros/core/error'
import {
  createProviderRequestCompiler,
  modelRequestDispatcher,
  type ModelDriver,
} from '@velaros-ai/velaros/model'
export type AuxiliaryModel = (signal: AbortSignal, purpose?: 'decision') => Promise<ModelDriver>

export async function auxiliaryDecision(
  options: {
    language: 'zh' | 'en'
    model: AuxiliaryModel
    allowed: () => boolean
    usage?: (tokens: number) => void
  },
  origin: 'skill-capture' | 'task-decision' | 'task-repair' | 'environment-setup',
  instructions: string,
  text: string,
  signal: AbortSignal
): Promise<unknown> {
  signal.throwIfAborted()
  const driver = await options.model(signal, origin === 'skill-capture' ? undefined : 'decision')
  signal.throwIfAborted()
  if (!options.allowed()) return
  const compiled = await createProviderRequestCompiler().compileModelTurn(
    {
      promptLanguage: options.language,
      instructions,
      cacheKey: origin + '-v1-' + options.language,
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
  signal.throwIfAborted()
  if (!compiled.okToSend || !options.allowed()) return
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
    }
  )) {
    if (delta.type === 'usage') {
      options.usage?.((delta.inputTokens ?? 0) + (delta.outputTokens ?? 0))
      continue
    }
    if (delta.type === 'reasoning' || delta.type === 'continuation') continue
    if (done) return
    if (delta.type === 'text') answer += delta.text
    else if (delta.type === 'finish' && delta.reason === 'stop') done = true
    else return
  }
  if (!done || signal.aborted) return
  return JSON.parse(answer)
}
