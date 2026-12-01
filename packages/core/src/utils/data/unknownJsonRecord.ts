/**
 * 将 JSON 载荷收敛为普通 record，并安全读取原始字段。
 */
import { isArray, isBoolean, isFiniteNumber, isPresent, isRecord, isString } from './typeGuards.js'

import { optionalWhen } from './optionalWhen.js'
import { isBlank } from './string.js'

/** 非 null 的纯对象（不含数组），形如 `{ ... }` 时为 true。 */
export { isPlainObject, isRecord } from './typeGuards.js'

/** 把 JSON 对象收敛成可按键读取的记录。 */
export function asRecord(value: unknown): Nullable<Record<string, unknown>> {
  return isRecord(value) ? value : null
}

/** 读取裁剪后的非空字符串。 */
export function readString(
  record: LooseOptional<Record<string, unknown>>,
  key: string
): Nullable<string> {
  return readStringScalar(record?.[key])
}

/** 读取原样字符串（保留空串与首尾空白）；非字符串返回 `null`。 */
export function readRawString(
  record: LooseOptional<Record<string, unknown>>,
  key: string
): Nullable<string> {
  return readRawStringScalar(record?.[key])
}

/**
 * 依据裁剪后的内容判断是否非空字符串；保留返回值两侧的原始空白。
 */
export function readStringPreserveOuterWhitespace(
  record: LooseOptional<Record<string, unknown>>,
  key: string
): Nullable<string> {
  const value = record?.[key]
  if (!isString(value)) return null

  return isBlank(value) ? null : value
}

/** 读取 JSON 字符串叶子：trim，并用 `isBlank` 丢弃空白。 */
export function readStringScalar(value: unknown): Nullable<string> {
  if (!isString(value)) return null
  const trimmed = value.trim()
  return isBlank(trimmed) ? null : trimmed
}

/** 读取原样字符串叶子（保留空串与首尾空白）；非字符串返回 `null`。 */
export function readRawStringScalar(value: unknown): Nullable<string> {
  return isString(value) ? value : null
}

/** 在多个 JSON 字符串叶子中读取第一个裁剪后的非空字符串。 */
export function readFirstString(...values: unknown[]): Nullable<string> {
  for (const value of values) {
    const text = readStringScalar(value)
    if (isPresent(text)) return text
  }

  return null
}

/** 读取记录里的有限数值。 */
export function readNumber(
  record: LooseOptional<Record<string, unknown>>,
  key: string
): Nullable<number> {
  const value = record?.[key]
  return isFiniteNumber(value) ? value : null
}

/** 读取有限数字叶子。 */
export function readNumberScalar(value: unknown): Nullable<number> {
  return isFiniteNumber(value) ? value : null
}

/** 读取记录里的布尔值。 */
export function readBoolean(
  record: LooseOptional<Record<string, unknown>>,
  key: string
): Nullable<boolean> {
  const value = record?.[key]
  return isBoolean(value) ? value : null
}

/** 保留实际的布尔值。 */
export function readBooleanScalar(value: unknown): Nullable<boolean> {
  return isBoolean(value) ? value : null
}

/** 读取可选字符串。 */
export function peekLooseString(
  record: LooseOptional<Record<string, unknown>>,
  key: string
): string | undefined {
  const value = record?.[key]
  return optionalWhen(isString, value)
}

/** 读取可选布尔值。 */
export function peekLooseBoolean(
  record: LooseOptional<Record<string, unknown>>,
  key: string
): boolean | undefined {
  const value = record?.[key]
  return optionalWhen(isBoolean, value)
}

/** 读取并清理字符串列表。 */
export function readStringArray(
  record: LooseOptional<Record<string, unknown>>,
  key: string
): string[] {
  const value = record?.[key]
  if (!isArray(value)) return []

  return value
    .filter((entry): entry is string => isString(entry))
    .map((entry) => entry.trim())
    .filter((entry) => !isBlank(entry))
}

/** 每个元素若为 string 则保留（不做 trim / 空白过滤）。 */
export function normalizeUnknownStringArray(value: unknown): string[] {
  return isArray(value) ? value.filter((entry): entry is string => isString(entry)) : []
}

/** 只保留数组中的对象记录。 */
export function readRecordsArray(
  record: LooseOptional<Record<string, unknown>>,
  key: string
): Array<Record<string, unknown>> {
  const value = record?.[key]
  if (!isArray(value)) return []

  return value.flatMap((item) => {
    const itemRecord = asRecord(item)
    return isPresent(itemRecord) ? [itemRecord] : []
  })
}
