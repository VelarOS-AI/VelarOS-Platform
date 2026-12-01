import type {
  NonFunctionCondition,
  OptionalWhenGuardedValue,
  OptionalWhenKnownTypeGuard,
  OptionalWhenTypeGuard,
} from '../../types/optional-when.js'
import type { VelarosRuntimeTypeGuardName } from '../../types/type-guards.js'
import { VelarosRuntimeTypeGuardNames } from '../../contract/constants.js'
import { AppError } from '@velaros-ai/core/error'
import { VelarosTypeGuardName } from './typeGuards.js'

/**
 * 条件为真时返回 `value`，否则返回 `undefined` 或显式 fallback。
 *
 * 替代业务里的 `cond ? value : undefined` / `cond ? undefined : value`。
 * 真分支有副作用或需短路求值时用 **`optionalWhenLazy`**。
 *
 * 类型守卫与同参 identity 请写 **`optionalWhen(isString, value)`**（勿写 **`optionalWhen(isString(value), value)`**）。
 * 需要默认值时写 **`optionalWhen(isString, value, '')`**。
 * 只有 `TypeGuards` 里的 predicate 函数会被当作类型守卫执行；其它函数作为条件传入会抛 VALIDATION。
 */
const OptionalWhenTypeGuardNames = new Set<VelarosRuntimeTypeGuardName>(
  VelarosRuntimeTypeGuardNames
)

/**
 * 只认 `TypeGuards` 家的谓词：靠 `typeGuards.ts` 打在函数上的注册符号品牌识别。
 *
 * 品牌用 `Symbol.for` 注册符号，故比函数身份比较更稳（双份模块副本下仍成立）。
 */
function isOptionalWhenTypeGuard<T>(value: unknown): value is OptionalWhenTypeGuard<T> {
  if (typeof value !== 'function') return false
  const typeGuardName = (value as { [VelarosTypeGuardName]?: unknown })[VelarosTypeGuardName]
  return (
    typeof typeGuardName === 'string' &&
    OptionalWhenTypeGuardNames.has(typeGuardName as VelarosRuntimeTypeGuardName)
  )
}

/** 取无效条件函数的诊断名称。 */
function describeOptionalWhenFunction(value: Function): string {
  return value.name || '<anonymous>'
}

/** 按条件选择输入值或回退值。 */
export function optionalWhen<G extends OptionalWhenKnownTypeGuard>(
  guard: G,
  value: unknown
): OptionalWhenGuardedValue<G> | undefined
/** 按条件选择输入值或回退值。 */
export function optionalWhen<G extends OptionalWhenKnownTypeGuard, F>(
  guard: G,
  value: unknown,
  fallback: F
): OptionalWhenGuardedValue<G> | F
/** 按条件选择输入值或回退值。 */
export function optionalWhen<C, T>(condition: NonFunctionCondition<C>, value: T): T | undefined
/** 按条件选择输入值或回退值。 */
export function optionalWhen<C, T, F>(
  condition: NonFunctionCondition<C>,
  value: T,
  fallback: F
): T | F
/** 按条件选择输入值或回退值。 */
export function optionalWhen<T, F = undefined>(
  conditionOrGuard: unknown | ((value: unknown) => value is T),
  value: unknown,
  fallback?: F
): T | F | undefined {
  if (typeof conditionOrGuard === 'function') {
    if (!isOptionalWhenTypeGuard<T>(conditionOrGuard)) {
      throw new AppError(
        'VALIDATION',
        `optionalWhen 的守卫位只接受 TypeGuards 里的谓词函数，收到的是 ${describeOptionalWhenFunction(conditionOrGuard)}。`
      )
    }
    return conditionOrGuard(value) ? (value as T) : fallback
  }
  return conditionOrGuard ? (value as T) : fallback
}

/**
 * 条件为真时执行 `value` 并返回结果，否则返回 `undefined`（短路求值）。
 *
 * 替代 `cond ? value() : undefined` 及真分支含调用的 `cond ? expr : undefined`。
 */
export function optionalWhenLazy<T>(condition: unknown, value: () => T): T | undefined {
  return condition ? value() : undefined
}
