import type { RuntimeNodeOptions } from '@velaros-ai/velaros'
import { AppError } from '@velaros-ai/velaros/core/error'
import { createNodeExecutionEnvironment } from '@velaros-ai/velaros/node'

export const PythonPackages =
  'numpy, pandas, matplotlib, openpyxl, xlsxwriter, PIL, pypdf, docx, pptx, requests, bs4, lxml'

export interface PythonInstallation {
  readonly executable: string
  readonly generation: string
  readonly name?: string
  readonly revoked?: AbortSignal
}

interface PythonPolicy {
  signal: AbortSignal
  current(): PythonInstallation | undefined
  assertCurrent?(): void
  watch?(selected: PythonInstallation, revoke: () => void): (() => void) | undefined
  acquire?(selected: PythonInstallation): Promise<{ release(): Promise<void> } | undefined>
  allowActivation?: boolean
}

/** 解释器由宿主授权。没有有效代次时不得回退到 PATH，包括管道中的 Python。 */
export function conversationExecution(
  execution: Parameters<typeof createNodeExecutionEnvironment>[0],
  policy: PythonPolicy
) {
  const create = (python?: string) =>
    createNodeExecutionEnvironment({
      ...execution,
      pythonExecutable: python ?? false,
      environment: python
        ? {
            PYTHONNOUSERSITE: '1',
            PYTHONDONTWRITEBYTECODE: '1',
            PYTHONPATH: undefined,
            PYTHONHOME: undefined,
            MPLBACKEND: 'Agg',
          }
        : undefined,
    })
  const base = create()
  const current = () => {
    const selected = policy.current()
    return selected?.revoked?.aborted ? undefined : selected
  }
  const available = () => Boolean(current())
  const execute: RuntimeNodeOptions['execute'] = async (input, output, cancellation) => {
    policy.assertCurrent?.()
    if (input.language !== 'python' && !input.pipe?.some((stage) => stage.language === 'python'))
      return base.execute(input, output, cancellation)
    const unavailable = () =>
      new AppError('UNAVAILABLE', 'Python Feature is unavailable for this session')
    const selected = current()
    if (!selected) throw unavailable()
    const revoke = new AbortController()
    const stop = policy.watch?.(selected, () => revoke.abort(unavailable()))
    const signal = AbortSignal.any([
      cancellation,
      policy.signal,
      revoke.signal,
      ...(selected.revoked ? [selected.revoked] : []),
    ])
    try {
      signal.throwIfAborted()
      const lease = await policy.acquire?.(selected)
      try {
        signal.throwIfAborted()
        policy.assertCurrent?.()
        const live = current()
        if (
          live?.generation !== selected.generation ||
          live.name !== selected.name ||
          live.executable !== selected.executable
        )
          throw unavailable()
        const python = create(selected.executable)
        if (!python.python) throw unavailable()
        return await python.execute(input, output, signal)
      } finally {
        await lease?.release()
      }
    } finally {
      stop?.()
    }
  }
  return {
    available,
    node: { ...base, python: Boolean(policy.allowActivation) || available(), execute },
  }
}
