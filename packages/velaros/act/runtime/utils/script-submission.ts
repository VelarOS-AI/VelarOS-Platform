import { isArray, isBoolean, isPlainObject, isString, isUndefined } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import { CodeProgramEditLimits, CodeSurfaceLimits } from '@velaros-ai/script/contracts'

import { MemoryReadLimits, ScriptLeaseLimits } from '../../system/contract/constants.js'
import { ObservationLimits } from '../contract/constants.js'
import type { ScriptSubmission } from '../types/session.js'

/** 提交不合约定：在任何检查、存档与执行之前拒绝。 */
function submissionInput(message: string): Error {
  return AppError.withFields('INPUT_SCHEMA', `输入不符合脚本提交约定：${message}`, {
    effect: 'none',
  })
}

/** 只含这些字段的普通对象。 */
function checkFields(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string
): void {
  const extra = Object.keys(value).find((key) => !allowed.includes(key))
  if (extra) throw submissionInput(`${label} 不接受字段 ${extra}`)
}

/** 长度在范围内的字符串。 */
function checkText(
  value: unknown,
  label: string,
  min: number,
  max: number = Number.MAX_SAFE_INTEGER
): void {
  if (!isString(value) || value.length < min || value.length > max)
    throw submissionInput(`${label} 需要 ${min} 到 ${max} 个字符`)
}

/** 值全是字符串的普通对象（附属模块、大字符串旁路）。 */
function checkStrings(value: unknown, label: string): void {
  if (!isPlainObject(value) || !Object.values(value).every(isString))
    throw submissionInput(`${label} 必须是值为字符串的对象`)
}

/** 一组精确替换：每处 oldText 不为空，一次最多 `CodeProgramEditLimits.edits` 处。 */
function checkEdits(value: unknown, label: string): void {
  if (!isArray(value) || value.length < 1 || value.length > CodeProgramEditLimits.edits)
    throw submissionInput(`${label} 需要 1 到 ${CodeProgramEditLimits.edits} 处替换`)
  value.forEach((edit, index) => {
    if (!isPlainObject(edit)) throw submissionInput(`${label}[${index}] 必须是对象`)
    checkFields(edit, ['oldText', 'newText', 'module'], `${label}[${index}]`)
    checkText(edit.oldText, `${label}[${index}].oldText`, 1)
    checkText(edit.newText, `${label}[${index}].newText`, 0)
    if (!isUndefined(edit.module)) checkText(edit.module, `${label}[${index}].module`, 0)
  })
}

/** 程序或独立的历史选择；持续观察可编辑当前源码，execute 另可声明结果租约。 */
function checkProgram(value: unknown, label: 'observe' | 'execute'): void {
  if (!isPlainObject(value)) throw submissionInput(`${label} 必须是对象`)
  if (!isUndefined(value.history)) {
    if (label !== 'observe') throw submissionInput('history 只能用于 observe')
    checkFields(value, ['history'], label)
    if (!isPlainObject(value.history)) throw submissionInput('history 必须是对象')
    const history = value.history
    if (history.kind === 'list') {
      checkFields(history, ['kind', 'cursor', 'limit'], 'history')
      if (!isUndefined(history.cursor)) checkText(history.cursor, 'history.cursor', 1)
    } else if (history.kind === 'read') {
      checkFields(history, ['kind', 'snapshotId', 'pointer', 'offset', 'limit'], 'history')
      checkText(history.snapshotId, 'history.snapshotId', 1)
      if (!isUndefined(history.pointer))
        checkText(history.pointer, 'history.pointer', 0, MemoryReadLimits.pointerChars)
      if (
        !isUndefined(history.offset) &&
        (!Number.isSafeInteger(history.offset) || (history.offset as number) < 0)
      )
        throw submissionInput('history.offset 需要非负安全整数')
    } else throw submissionInput('history.kind 必须是 list 或 read')
    const max = history.kind === 'list' ? ObservationLimits.maxList : ObservationLimits.maxReadChars
    if (
      !isUndefined(history.limit) &&
      (!Number.isSafeInteger(history.limit) ||
        (history.limit as number) < 1 ||
        (history.limit as number) > max)
    )
      throw submissionInput(`history.limit 需要 1 到 ${max} 的整数`)
    return
  }
  const lease = label === 'execute' ? ['retainTurns', 'timeoutMs'] : ['refresh']
  if (
    label === 'execute' &&
    !isUndefined(value.timeoutMs) &&
    (!Number.isSafeInteger(value.timeoutMs) ||
      (value.timeoutMs as number) < 1 ||
      (value.timeoutMs as number) > CodeSurfaceLimits.maxExecutionTimeoutMs)
  )
    throw submissionInput(
      `timeoutMs 需要 1 到 ${CodeSurfaceLimits.maxExecutionTimeoutMs} 的整数毫秒`
    )
  if (label === 'observe' && !isUndefined(value.refresh) && !isBoolean(value.refresh))
    throw submissionInput('observe.refresh 必须是布尔值')
  if (!isUndefined(value.snapshot)) {
    if (label !== 'observe') throw submissionInput('snapshot 只能用于 observe')
    checkFields(value, ['snapshot', 'refresh'], label)
    if (!isPlainObject(value.snapshot)) throw submissionInput('snapshot 必须是对象')
    checkFields(value.snapshot, ['provider', 'plan', 'input'], 'snapshot')
    checkText(value.snapshot.provider, 'snapshot.provider', 1, 128)
    checkText(value.snapshot.plan, 'snapshot.plan', 1, 128)
    if (!Object.hasOwn(value.snapshot, 'input')) throw submissionInput('snapshot 需要 input')
  } else if (!isUndefined(value.source)) {
    checkFields(
      value,
      [
        'source',
        'language',
        'modules',
        'input',
        'blobs',
        ...(label === 'execute' ? ['pipe'] : []),
        ...lease,
      ],
      label
    )
    checkText(value.source, `${label}.source`, 1)
    if (!isUndefined(value.language)) {
      checkText(value.language, 'language', 1, 32)
      if (value.language !== 'node' && (label !== 'execute' || !isUndefined(value.modules)))
        throw submissionInput('非 Node 语言仅限执行源码，不接受 JS 模块或只读观察')
    }
    if (!isUndefined(value.pipe)) {
      if (
        !isArray(value.pipe) ||
        !value.pipe.length ||
        value.pipe.length > CodeSurfaceLimits.pipeSteps
      )
        throw submissionInput(`pipe 需要 1 到 ${CodeSurfaceLimits.pipeSteps} 个后续程序`)
      for (const step of value.pipe) {
        if (!isPlainObject(step)) throw submissionInput('pipe 每一步必须是对象')
        checkFields(step, ['language', 'code'], 'pipe')
        checkText(step.language, 'pipe.language', 1, 32)
        checkText(step.code, 'pipe.code', 1, CodeSurfaceLimits.sourceChars)
      }
    }
    if (!isUndefined(value.modules)) checkStrings(value.modules, `${label}.modules`)
  } else if (!isUndefined(value.sourceRef)) {
    checkFields(value, ['sourceRef', 'edits', 'input', 'blobs', ...lease], label)
    checkText(value.sourceRef, `${label}.sourceRef`, 1, 128)
    if (!isUndefined(value.edits)) checkEdits(value.edits, `${label}.edits`)
  } else if (label === 'observe' && !isUndefined(value.edits)) {
    checkFields(value, ['edits', 'input', 'blobs', ...lease], label)
    checkEdits(value.edits, `${label}.edits`)
  } else {
    throw submissionInput(
      label === 'observe'
        ? 'observe 需要 source、sourceRef、edits、snapshot 或 history'
        : 'execute 需要 source 或 sourceRef'
    )
  }
  if (!isUndefined(value.blobs)) checkStrings(value.blobs, `${label}.blobs`)
  const turns = value.retainTurns
  if (
    !isUndefined(turns) &&
    turns !== 'task' &&
    turns !== 'segment' &&
    !(
      Number.isSafeInteger(turns) &&
      (turns as number) >= 1 &&
      (turns as number) <= ScriptLeaseLimits.maxTurns
    )
  )
    throw submissionInput(
      `retainTurns 需要 1 到 ${ScriptLeaseLimits.maxTurns} 的整数、'segment' 或 'task'`
    )
}

/** 一次脚本提交（文本协议解出来的，或宿主直接交来的），按 `ScriptSubmission` 逐项核对：至少有 observe 或 execute。 */
export function checkScriptSubmission(value: unknown): asserts value is ScriptSubmission {
  if (!isPlainObject(value)) throw submissionInput('提交必须是对象')
  checkFields(value, ['observe', 'execute'], '提交')
  if (isUndefined(value.observe) && isUndefined(value.execute))
    throw submissionInput('至少要有 observe 或 execute')
  if (!isUndefined(value.observe)) checkProgram(value.observe, 'observe')
  if (!isUndefined(value.execute)) checkProgram(value.execute, 'execute')
}
