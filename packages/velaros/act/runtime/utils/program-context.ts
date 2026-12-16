import { createHash } from 'node:crypto'

import type { ContextContent, ContextRecord } from '@velaros-ai/context'
import { Log } from '@velaros-ai/core'
import {
  isArray,
  isBoolean,
  isEmpty,
  isFiniteNumber,
  isNull,
  isObject,
  isPlainObject,
  isString,
  optionalWhen,
  stringifyPretty,
} from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import { unifiedLineDiff } from '@velaros-ai/core/utils/textDiff'
import {
  type ScriptOutputPresentation,
  type ScriptOutputProjection,
  scriptOutputs,
} from '@velaros-ai/script'

import type { ScriptControlIdentity } from '../types/runtime.js'
import type { SegmentOutputView } from '../types/segment.js'
import type { ScriptSubmissionReceipt } from '../types/session.js'

import { ActRuntimeTuning } from './tuning.js'

/** 接受当前与历史执行标识的归档结果记录。 */
export function checkProgramResultRecord(record: ContextRecord): void {
  if (
    record.kind !== 'audit' ||
    !/^script:(?:[a-f0-9]{8}|[0-9a-f-]{36}):result$/u.test(record.title)
  )
    throw new AppError('RESULT_REF', '引用不是当前会话的执行结果')
}

/** 按实际编码需求返还短结果的空闲份额；总池仍等于原均分份额乘结果数。 */
export function allocateProgramResultBudgets(
  demands: readonly number[],
  equalChars: number
): readonly number[] {
  const share = Math.max(0, Math.floor(equalChars))
  const needs = demands.map((chars) => Math.max(0, Math.ceil(chars)))
  const budgets = needs.map((chars) => Math.min(chars, share))
  let remaining = share * needs.length - budgets.reduce((sum, chars) => sum + chars, 0)
  while (remaining > 0) {
    const pending = needs.flatMap((chars, index) => (chars > budgets[index]! ? [index] : []))
    if (isEmpty(pending)) break
    const extra = Math.max(1, Math.floor(remaining / pending.length))
    for (const index of pending) {
      const granted = Math.min(extra, remaining, needs[index]! - budgets[index]!)
      budgets[index]! += granted
      remaining -= granted
      if (!remaining) break
    }
  }
  return budgets
}

/** 沿用逐块展示身份；实际表示和来源全部一致才允许旧历史覆盖当前正文。 */
export function programOutputViews(
  sessionId: string,
  ref: string,
  sourceRef: string,
  projection: ScriptOutputProjection
): readonly SegmentOutputView[] {
  return projection.blocks
    .filter((block) => block.bodyIncluded && block.text)
    .map((block) => ({
      key: block.key,
      fingerprint: scriptOutputs.hash([sessionId, ref, sourceRef, projection.format, block]),
    }))
}

/** 覆盖只属于当前实际投影；试投影与最终投影的片段不同则必须分别核对。 */
export function programCoveredOutputs(
  sessionId: string,
  ref: string,
  sourceRef: string,
  projection: ScriptOutputProjection,
  previous: readonly SegmentOutputView[]
): readonly ScriptOutputPresentation[] {
  const views = programOutputViews(sessionId, ref, sourceRef, projection)
  return projection.blocks.filter((block) =>
    views.some(
      (view) =>
        view.key === block.key &&
        previous.some((entry) => entry.key === view.key && entry.fingerprint === view.fingerprint)
    )
  )
}

/** 从 Runtime 回执提取有限纠错信息，使结果正文引用化后仍能定位最近一次失败。 */
export function programFailure(value: unknown) {
  if (!isPlainObject(value)) return undefined
  const receipt = value as {
    status?: string
    observe?: unknown
    execute?: unknown
    executions?: unknown[]
    result?: { failed?: unknown }
    error?: unknown
  }
  // 同批前一段可能只是被取消；优先交付带草稿的真实检查失败。
  const failures = [receipt.observe, receipt.execute, ...(receipt.executions ?? [])].filter(
    (item) => isObject(item) && Reflect.get(item, 'status') === 'rejected'
  )
  const rejected =
    failures.find((item) => isObject(item) && Reflect.get(item, 'draftRef')) ??
    failures.find((item) => isObject(item) && Reflect.get(item, 'code') !== 'CANCELLED') ??
    failures[0]
  const failure = rejected ?? receipt.result?.failed ?? receipt.error
  if (!isObject(failure)) return isString(failure) ? { message: failure.slice(0, 800) } : undefined
  const data = failure as {
    code?: unknown
    message?: unknown
    draftRef?: unknown
    suggestedEdits?: unknown
    diagnostics?: Array<{ line?: number; column?: number; message?: unknown; frame?: unknown }>
  }
  return {
    code: isString(data.code) ? data.code.slice(0, 80) : undefined,
    message: isString(data.message) ? data.message.slice(0, 800) : '执行失败，请读取完整回执',
    draftRef: optionalWhen(isString, data.draftRef),
    // 引用化时仍保留完整的短补丁；不截断 oldText，否则无法唯一匹配。
    suggestedEdits:
      rejected &&
      isArray(data.suggestedEdits) &&
      data.suggestedEdits.length <= 3 &&
      data.suggestedEdits.every(
        (edit): edit is { oldText: string; newText: string } =>
          isPlainObject(edit) &&
          isString(edit.oldText) &&
          edit.oldText.length <= 40 &&
          isString(edit.newText) &&
          edit.newText.length <= 48
      )
        ? data.suggestedEdits.map(({ oldText, newText }) => ({ oldText, newText }))
        : undefined,
    diagnostics: data.diagnostics?.slice(0, 3).map((item) => ({
      line: item.line,
      column: item.column,
      message: isString(item.message) ? item.message.slice(0, 500) : undefined,
      frame: isString(item.frame) ? item.frame.slice(0, 240) : undefined,
    })),
    omittedDiagnostics: Math.max(0, (data.diagnostics?.length ?? 0) - 3),
  }
}

/** 输出比较只取脚本结果，执行身份与调用日志留在原始审计记录。 */
export function programContentText(content: Optional<ContextContent>, source = false): string {
  if (!content) return ''
  try {
    const data = JSON.parse(content.text)
    if (source && isString(data.source)) return data.source
    if (!source) return stringifyPretty(data.result ?? data)
  } catch {
    Log.tag('ActRuntime').debug(
      'program-context 已进入异常处理或降级分支'
    ) /* 截取材料无法解析时保留原文与截断标记。 */
  }
  return content.text
}

/** 差量仅说明变化，当前正文独立提供；缺少完整基线时不声称没有变化。 */
export function programContentChange(
  before: Optional<ContextContent>,
  after: Optional<ContextContent>,
  source = false
): { changed: boolean; patch: string; truncated: boolean; purpose: 'change-summary' } {
  const comparable = (content: Optional<ContextContent>): string => {
    const text = programContentText(content, source)
    if (content)
      try {
        const data = JSON.parse(content.text)
        if (source) {
          const { source: _source, ...configuration } = data
          if (!isEmpty(Object.keys(configuration)))
            return `${text}\n// modules / input / blobs\n${stringifyPretty(configuration)}`
        } else if (isPlainObject(data.result) && isPlainObject(data.result.process)) {
          const { logPath: _logPath, ...process } = data.result.process
          return stringifyPretty({ ...data.result, process })
        }
      } catch {
        Log.tag('ActRuntime').debug(
          'program-context 已进入异常处理或降级分支'
        ) /* 截断状态由下方完整性标记说明。 */
      }
    return text
  }
  const a = comparable(before)
  const b = comparable(after)
  const incomplete = Boolean(
    (before && before.totalChars > before.text.length) ||
      (after && after.totalChars > after.text.length)
  )
  const changed = incomplete ? before?.record.objectId !== after?.record.objectId : a !== b
  const patch = changed
    ? unifiedLineDiff(a, b, {
        from: before?.record.ref.id ?? 'empty',
        to: after?.record.ref.id ?? 'empty',
        editLimit: ActRuntimeTuning.edits,
        contextLines: 2,
      })
    : ''
  return {
    changed,
    patch: patch.slice(0, 1600),
    truncated: incomplete || patch.length > 1600,
    purpose: 'change-summary',
  }
}

/** 递归稳定键顺序，用于比较同一控制调用的输入；数组保留顺序。 */
export function stableProgramJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    isPlainObject(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]])
        )
      : item
  )
}

/** 宿主调用身份包含会话范围，模型调用 ID 只作为已接受响应身份的一部分。 */
export function scriptControlIdentity(
  sessionId: string,
  callId: string,
  operation: string,
  input: unknown,
  expectedObservation: Nullable<string>
): ScriptControlIdentity {
  const hash = createHash('sha256')
    .update(stableProgramJson([sessionId, callId]))
    .digest('hex')
    .slice(0, 32)
  return {
    id: `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20)}`,
    fingerprint: createHash('sha256').update(stableProgramJson({ operation, input })).digest('hex'),
    expectedObservation,
  }
}

/** 固定脚本提交的 JSON 参数，拒绝无法无损持久化的数据。 */
export function scriptInputCopy<T>(input: T): T {
  const seen = new Set<object>()
  const copy = (value: unknown): unknown => {
    if (isNull(value) || isString(value) || isBoolean(value) || isFiniteNumber(value)) return value
    if (
      (!isObject(value) && !isNull(value)) ||
      seen.has(value) ||
      (!isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
    )
      throw AppError.withFields('INPUT_SCHEMA', '脚本参数必须是无环 JSON 值', { effect: 'none' })
    seen.add(value)
    const result = isArray(value)
      ? value.map(copy)
      : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)]))
    seen.delete(value)
    return Object.freeze(result)
  }
  return copy(input) as T
}

/** 已占位但缺少完成回执的提交必须核对，任何恢复路径都不能授权重跑。 */
export function recoverScriptSubmission(
  receipt: ScriptSubmissionReceipt,
  control: ScriptControlIdentity
): ScriptSubmissionReceipt {
  if (receipt.status === 'prepared')
    throw AppError.withFields('SCRIPT_UNRESOLVED', '原提交已占位但缺少最终回执，需要核对执行效果', {
      invocationId: control.id,
      effect: 'unknown',
    })
  return receipt
}
