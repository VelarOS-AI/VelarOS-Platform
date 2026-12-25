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
    meter?: (input: number, output: number, cached?: number) => void
  },
  origin: 'skill-capture' | 'task-decision' | 'task-repair' | 'environment-setup',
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
      options.meter?.(delta.inputTokens, delta.outputTokens, delta.cacheReadTokens)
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
