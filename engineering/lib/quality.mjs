// 用途：为质量门和逐文件测试提供共享截止时间、进程树回收与有界诊断输出。
import { spawn } from 'node:child_process'
import { OwnedChildProcess } from './processLifecycle.mjs'

const OutputLimit = 128 * 1024

export function qualityDeadline(budgetMs, inherited = process.env.VELAROS_CHECK_DEADLINE) {
  const deadline = Date.now() + budgetMs
  if (inherited === undefined) return deadline
  const value = Number(inherited)
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid quality deadline')
  return Math.min(value, deadline)
}

export async function runQualityProcess(command, args, { cwd, deadline, signal, env = {} }) {
  const started = performance.now()
  const remaining = deadline - Date.now()
  if (remaining <= 0 || signal?.aborted)
    return { exitCode: null, timedOut: true, durationMs: 0, output: 'Quality budget exhausted' }
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const owner = new OwnedChildProcess(child, { deadlineAt: deadline, label: command })
  let output = ''
  const append = (chunk) => {
    output = (output + chunk.toString()).slice(-OutputLimit)
  }
  const stop = () => {
    void owner.stop().catch((error) => append(error.message))
  }
  child.stdout.on('data', append)
  child.stderr.on('data', append)
  signal?.addEventListener('abort', stop, { once: true })
  try {
    const { record, error, timedOut, stopped } = await owner.done
    if (error) append(error.message)
    if (record?.signal && !timedOut && !stopped)
      append(`\nProcess exited with signal ${record.signal}\n`)
    return {
      exitCode: error || stopped ? null : (record?.code ?? null),
      exitSignal: record?.signal ?? null,
      timedOut: timedOut || stopped || !!signal?.aborted,
      durationMs: Math.round(performance.now() - started),
      output,
    }
  } finally {
    signal?.removeEventListener('abort', stop)
  }
}

/** 共用每步的退出语义，调用方决定执行顺序和失败后是否继续。 */
export function createQualityRunner({
  cwd,
  deadline,
  signal,
  env,
  results = [],
  log = console.info,
}) {
  return async function run(name, command, args) {
    const result = await runQualityProcess(command, args, { cwd, deadline, signal, env })
    results.push({ name, ...result })
    const ok = result.exitCode === 0 && !result.timedOut
    log(`[check] ${ok ? 'PASS' : 'FAIL'} ${name} ${result.durationMs}ms`)
    if (!ok) console.error(result.output)
    return ok
  }
}
