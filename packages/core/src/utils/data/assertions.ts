import { AppError, type ErrorContext } from '@velaros-ai/core/error'
import { isPresent } from './typeGuards.js'

/** 断言内部约定成立。 */
export function assertInvariant(
  condition: unknown,
  message: string,
  context: ErrorContext = {}
): asserts condition {
  if (!condition) {
    throw new AppError('INVARIANT', message, undefined, context)
  }
}

/** 断言给定值存在。 */
export function assertPresent<T>(
  value: T,
  message: string,
  context: ErrorContext = {}
): asserts value is NonNullable<T> {
  if (!isPresent(value)) {
    throw new AppError('ASSERTION', message, undefined, context)
  }
}

/** 返回必需的非空值。 */
export function required<T>(value: T, message: string, context: ErrorContext = {}): NonNullable<T> {
  assertPresent(value, message, context)
  return value
}
