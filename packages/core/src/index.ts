export * from './assert.js'
export { VelarosRuntimeTypeGuardNames } from './contract/constants.js'
export * from './error.js'
export { Log } from './logger/index.js'
export * from './result.js'
export type { StableJsonOptions } from './types/json.js'
export type { ReadBoundedBytesOptions } from './types/streams.js'
export type { VelarosRuntimeTypeGuardName, VelarTypeGuards } from './types/type-guards.js'
export { compact, first, isEmpty, last, sum, unique } from './utils/data/array.js'
export { readErrnoCode } from './utils/data/errors.js'
export { fileMetadataToken } from './utils/data/fileMetadata.js'
export { sha256Hex } from './utils/data/hash.js'
export { stableStringify, stringifyPretty } from './utils/data/json.js'
export { mapDefined } from './utils/data/mapDefined.js'
export { toNullable, toOptional } from './utils/data/nullish.js'
export { clamp } from './utils/data/number.js'
export { optionalWhen, optionalWhenLazy } from './utils/data/optionalWhen.js'
export {
  clampToCodePointBoundary,
  resourceScorer,
  isBlank,
  takeTail,
  textLineSpans,
  truncate,
} from './utils/data/string.js'
export { unifiedLineDiff } from './utils/data/textDiff.js'
export {
  isArray,
  isBigInt,
  isBoolean,
  isFalse,
  isFiniteNumber,
  isFunction,
  isNonBlankString,
  isNonEmptyArray,
  isNotNull,
  isNotUndefined,
  isNull,
  isNumber,
  isObject,
  isPlainObject,
  isPositiveNumber,
  isPresent,
  isRecord,
  isString,
  isSymbol,
  isTrue,
  isUndefined,
  numberOrNull,
  trimmedStringOrEmpty,
  TypeGuards,
  VelarosTypeGuardName,
} from './utils/data/typeGuards.js'
export { readBoundedBytes } from './utils/io/readBoundedBytes.js'
export { waitWithSignal } from './utils/io/waitWithSignal.js'
export { type SystemProxyTransportApi, SystemProxyTransport } from './impl/SystemProxyTransport.js'
