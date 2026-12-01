import type { VelarosRuntimeTypeGuardName, VelarTypeGuards } from './type-guards.js'

export type AnyFunction = (...args: any[]) => unknown
export type OptionalWhenTypeGuard<T> = (value: unknown) => value is T
/**
 * 可当守卫传入的谓词闭集，**由 `VelarosRuntimeTypeGuardNames` 派生**。
 *
 * 早期版本把这 21 个守卫在本文件里又抄了两份（一份类型联合、一份运行时 Set）。三份清单同义
 * 不同源，新增守卫只要漏改一处就会出现「类型允许但运行时抛 TypeError」的裂缝，故改为单源派生。
 */
export type OptionalWhenKnownTypeGuard = VelarTypeGuards[VelarosRuntimeTypeGuardName]
export type OptionalWhenGuardedValue<T> =
  T extends OptionalWhenTypeGuard<infer Value> ? Value : never
export type NonFunctionCondition<T> = T extends AnyFunction ? never : T
