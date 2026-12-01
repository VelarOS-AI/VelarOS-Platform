export { Log } from './logger/index.js'
export * from './assert.js'
export * from './error.js'
export * from './result.js'
export {
  TypeGuards,
  VelarosTypeGuardName,
  isNull,
  isNotNull,
  isUndefined,
  isNotUndefined,
  isPresent,
  isBoolean,
  isTrue,
  isFalse,
  isString,
  isNonBlankString,
  trimmedStringOrEmpty,
  isNumber,
  isPositiveNumber,
  numberOrNull,
  isFiniteNumber,
  isFunction,
  isBigInt,
  isSymbol,
  isObject,
  isRecord,
  isPlainObject,
  isArray,
  isNonEmptyArray,
} from './utils/data/typeGuards.js'
export type { VelarTypeGuards, VelarosRuntimeTypeGuardName } from './types/type-guards.js'
export { compact, first, isEmpty, last, sum, unique } from './utils/data/array.js'
export { readErrnoCode } from './utils/data/errors.js'
export type { StableJsonOptions } from './types/json.js'
export { stableStringify, stringifyPretty } from './utils/data/json.js'
export { mapDefined } from './utils/data/mapDefined.js'
export { toNullable, toOptional } from './utils/data/nullish.js'
export { clamp } from './utils/data/number.js'
export { optionalWhen, optionalWhenLazy } from './utils/data/optionalWhen.js'
export { clampToCodePointBoundary, isBlank, takeTail, truncate } from './utils/data/string.js'
export { unifiedLineDiff } from './utils/data/textDiff.js'

export { VelarosRuntimeTypeGuardNames } from './contract/constants.js'
