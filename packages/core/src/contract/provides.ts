/** Core 已发布的基础函数、构造器与实例。各入口按运行环境转发。 */
export { AppError } from '../impl/AppError.js'
export type {
  ExclusiveSqliteLockApi,
  ExclusiveSqliteLockConnection,
} from '../impl/ExclusiveSqliteLock.js'
export { createExclusiveSqliteLock } from '../impl/ExclusiveSqliteLock.js'
export type { FileSecretBoxApi, FileSecretBoxOptions } from '../impl/FileSecretBox.js'
export { createFileSecretBox } from '../impl/FileSecretBox.js'
export type { KeyedSerialQueueApi } from '../impl/KeyedSerialQueue.js'
export { createKeyedSerialQueue } from '../impl/KeyedSerialQueue.js'
export type { NodeProcessControlApi } from '../impl/NodeProcessControl.js'
export { nodeProcessControl } from '../impl/NodeProcessControl.js'
export { TimerScope } from '../impl/TimerScope.js'
export type { AppErrorOptions, ErrorCode, ErrorContext, SerializedError } from '../types/error.js'
export type { FetchTimeoutOptions, FetchTransport } from '../types/fetch.js'
export type {
  AtomicFileWriteContent,
  AtomicFileWriteOptions,
  AtomicJsonFileWriteOptions,
  AtomicTextFileWriteOptions,
} from '../types/file-persistence.js'
export type { StableJsonOptions } from '../types/json.js'
export type { ReadBoundedBytesOptions } from '../types/streams.js'
export type {
  DebouncedTimerCallback,
  TimerHost,
  TimerLease,
  TimerScopeKind,
  TimerScopeOptions,
  TimerTaskOptions,
  TimerTimeoutOptions,
} from '../types/timers.js'
export type { VelarosRuntimeTypeGuardName, VelarTypeGuards } from '../types/type-guards.js'
export { compact, first, isEmpty, last, sum, unique } from '../utils/data/array.js'
export { assertInvariant, assertPresent, required } from '../utils/data/assertions.js'
export { readErrnoCode } from '../utils/data/errors.js'
export { fileMetadataToken } from '../utils/data/fileMetadata.js'
export { sha256Hex } from '../utils/data/hash.js'
export { stableStringify, stringifyPretty } from '../utils/data/json.js'
export { mapDefined } from '../utils/data/mapDefined.js'
export { createAbortError, createTimeoutError } from '../utils/data/named-error.js'
export { toNullable, toOptional } from '../utils/data/nullish.js'
export { clamp, clampRounded } from '../utils/data/number.js'
export { optionalWhen, optionalWhenLazy } from '../utils/data/optionalWhen.js'
export { Result } from '../utils/data/result.js'
export { shortReferenceId } from '../utils/data/shortReferenceId.js'
export {
  clampToCodePointBoundary,
  resourceScorer,
  isBlank,
  takeTail,
  textLineSpans,
  truncate,
} from '../utils/data/string.js'
export { unifiedLineDiff } from '../utils/data/textDiff.js'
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
} from '../utils/data/typeGuards.js'
export {
  asRecord,
  normalizeUnknownStringArray,
  peekLooseBoolean,
  peekLooseString,
  readBoolean,
  readBooleanScalar,
  readFirstString,
  readNumber,
  readNumberScalar,
  readRawString,
  readRawStringScalar,
  readRecordsArray,
  readString,
  readStringArray,
  readStringPreserveOuterWhitespace,
  readStringScalar,
} from '../utils/data/unknownJsonRecord.js'
export { fetchWithTimeout } from '../utils/io/fetchWithTimeout.js'
export {
  writeFileAtomically,
  writeFileAtomicallySync,
  writeFileOnce,
  writeFileOnceSync,
  writeJsonFileAtomically,
  writeJsonFileAtomicallySync,
  writeTextFileAtomically,
  writeTextFileAtomicallySync,
} from '../utils/io/FilePersistence.js'
export { resolveRealPath } from '../utils/io/RealPath.js'
export { readBoundedBytes } from '../utils/io/readBoundedBytes.js'
export { waitWithSignal } from '../utils/io/waitWithSignal.js'
export type { SystemProxyTransportApi } from '../impl/SystemProxyTransport.js'
export { SystemProxyTransport } from '../impl/SystemProxyTransport.js'
