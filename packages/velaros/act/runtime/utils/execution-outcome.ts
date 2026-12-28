import {
  isArray,
  isEmpty,
  isFalse,
  isFiniteNumber,
  isNull,
  isPlainObject,
  isString,
  isTrue,
  toNullable,
} from '@velaros-ai/core'

import type { ActExecutionFailure, ActExecutionSummary } from '../types/trace.js'

const CancelledCodes = ['CANCELLED', 'ABORTED']

/** 已退出且回收完成的普通程序错误；取消、限额、宿主故障与未落定调用继续中止后续派发。 */
export function isCompletedProcessFailure(result: unknown): boolean {
  if (!isPlainObject(result) || !isTrue(result.checked) || !isPlainObject(result.result))
    return false
  const value = result.result
  const process = value.process
  return (
    isPlainObject(value.failed) &&
    value.failed.code === 'PROGRAM_ERROR' &&
    isPlainObject(process) &&
    isTrue(process.launched) &&
    Number.isInteger(process.exitCode) &&
    process.exitCode !== 0 &&
    isNull(process.signal) &&
    !process.timedOut &&
    !process.aborted &&
    !process.cleanupIncomplete &&
    isFalse(process.logTruncated) &&
    (!value.unsettled || (isArray(value.unsettled) && isEmpty(value.unsettled)))
  )
}

/** 从持久进程回执生成输出详情；日志路径优先，成功退出不推断文件效果。 */
export function executionProcessOutput(result: unknown): string | undefined {
  if (
    !isPlainObject(result) ||
    !isPlainObject(result.result) ||
    !isPlainObject(result.result.process)
  )
    return undefined
  const process = result.result.process
  return JSON.stringify({
    exitCode: process.exitCode,
    signal: process.signal,
    logPath: process.logPath,
    truncated: process.truncated,
    stderr: process.stderr,
    stdout: process.stdout,
  })
}

/**
 * 一次执行的落定状态，由它的持久结果和调用回执推出；运行时记任务状态、追踪给宿主摘要都走这里。
 * 没有结果就还在运行；结果或调用回执里有未知效果（或调用没有回执）时是 unknown，要先核对，
 * 这时 failure 只在脚本本身也失败了才有。
 */
export function executionOutcome(
  result: unknown,
  receipts: ReadonlyArray<Optional<{ readonly effect?: string }>>
): Pick<ActExecutionSummary, 'status' | 'failure'> {
  if (!isPlainObject(result)) return { status: 'running', failure: null }
  const failure = executionFailure(result)
  if (
    result.effect === 'unknown' ||
    receipts.some((receipt) => !receipt || receipt.effect === 'unknown')
  )
    return { status: 'unknown', failure }
  if (!failure) return { status: 'succeeded', failure: null }
  // 同批失败后被中止的、宿主取消的、中断时一个调用都还没发出的，都算取消
  const cancelled =
    CancelledCodes.includes(failure.code) || (failure.code === 'INTERRUPTED' && isEmpty(receipts))
  return { status: cancelled ? 'cancelled' : 'failed', failure }
}

/** 持久结果里记下的运行耗时（毫秒）；没有结果、或结果里没记耗时时为 null。 */
export function executionDuration(result: unknown): Nullable<number> {
  if (!isPlainObject(result) || !isPlainObject(result.timing)) return null
  const { durationMs } = result.timing
  return isFiniteNumber(durationMs) && durationMs >= 0 ? durationMs : null
}

/** 结果里的失败原因：没过检查、导入了没授权的模块、脚本抛错、调用没落定、中断或被拒绝。 */
function executionFailure(result: Record<string, unknown>): Nullable<ActExecutionFailure> {
  if (result.code === 'INTERRUPTED')
    return {
      code: 'INTERRUPTED',
      message: 'Execution interrupted. The script was not retried.',
      line: null,
    }
  if (result.status === 'rejected' || (isString(result.code) && !('checked' in result))) {
    // 没过检查的控制回执带着诊断：第一条比回执的提示更能说明哪里错了
    const diagnostic = firstDiagnostic(result.diagnostics)
    return {
      code: isString(result.code) ? result.code : 'SCRIPT_FAILED',
      message:
        diagnostic?.message ?? (isString(result.message) ? result.message : 'Script did not run'),
      line: toNullable(diagnostic?.line),
    }
  }
  if (isFalse(result.checked)) {
    const modules = result.needsModules
    if (isArray(modules))
      return {
        code: 'NEEDS_MODULES',
        message: `Unauthorized module imports: ${modules.join(', ')}`,
        line: null,
      }
    const diagnostic = firstDiagnostic(
      (result.check as Optional<{ diagnostics?: unknown }>)?.diagnostics
    )
    return {
      code: 'SCRIPT_CHECK',
      message: diagnostic?.message ?? 'Script validation failed',
      line: toNullable(diagnostic?.line),
    }
  }
  const outcome = result.result as Optional<{
    failed?: { code: string; message: string; line?: number }
    unsettled?: readonly string[]
  }>
  if (outcome?.failed)
    return {
      code: outcome.failed.code,
      message: outcome.failed.message,
      line: toNullable(outcome.failed.line),
    }
  if (outcome?.unsettled?.length)
    return {
      code: 'UNSETTLED',
      message: `Unsettled calls at script exit: ${outcome.unsettled.join(', ')}`,
      line: null,
    }
  return null
}

/** 诊断列表里的第一条；形状不对时当作没有。 */
function firstDiagnostic(diagnostics: unknown): Optional<{ line: number; message: string }> {
  const first = isArray(diagnostics) ? diagnostics[0] : undefined
  return isPlainObject(first) && isString(first.message) && isFiniteNumber(first.line)
    ? {
        line: first.line,
        message: isFiniteNumber(first.column)
          ? `column ${first.column}: ${first.message}`
          : first.message,
      }
    : undefined
}
