import { satisfies, valid, validRange } from 'semver'
import { z } from 'zod'

import { AppError, type ErrorCode } from '@velaros-ai/core/error'

import { FeatureContributionPoints, FeatureLimits } from '../contract/constants.js'
import type { FeatureContributionKind, FeatureWhen } from '../types/manifest.js'

/** 身份沿用 npm 风格；冒号只用于宿主生成的注册键。 */
export const FeatureId = z
  .string()
  .max(FeatureLimits.idChars)
  .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u)
export const LocalId = z
  .string()
  .max(FeatureLimits.idChars)
  .regex(/^[a-z0-9][a-z0-9._-]*$/u)
export const FeatureModuleName = z
  .string()
  .max(FeatureLimits.idChars)
  .regex(/^feature:[a-z][a-z0-9-]*$/u)
export const OperationName = z
  .string()
  .max(FeatureLimits.idChars)
  .regex(/^[A-Za-z_$][\w$]*$/u)
  .refine((name) => !['__proto__', 'prototype', 'constructor'].includes(name), '保留字段名')

/** 安装路径既可传给文件系统，也可作为视图资源路径；拒绝两种解释间有歧义的写法。 */
export const ArchivePath = z
  .string()
  .max(FeatureLimits.pathChars)
  .refine(
    (path) =>
      !/[<>:"\\|?*#%]|\p{Cc}/u.test(path) &&
      path
        .split('/')
        .every(
          (part) =>
            part.length > 0 &&
            !/[. ]$/u.test(part) &&
            !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part)
        ),
    '需要归档内的相对文件路径'
  )

export const FeatureVersion = z
  .string()
  .refine(
    (value) => /^\d/u.test(value) && value === value.trim() && valid(value) !== null,
    '需要完整语义版本'
  )
export const FeatureVersionRange = z
  .string()
  .refine(
    (value) => value.trim().length > 0 && validRange(value) !== null,
    '需要非空的语义版本范围'
  )

/** 依赖上下文只发布一个布尔值，依赖身份按原样取出再与清单比对。 */
export function dependencyContextId(when?: string): string | undefined {
  return when?.match(/^dependency\.(.+)\.enabled$/u)?.[1]
}

export const When = z.custom<FeatureWhen>(
  (value) =>
    value === 'project.bound' ||
    (typeof value === 'string' && FeatureId.safeParse(dependencyContextId(value)).success),
  '需要宿主发布的上下文键'
)

/** 字段路径可供 UI 定位，面向开发者的消息同时包含失败原因。 */
export function manifestError(
  code: ErrorCode,
  path: string,
  reason: string,
  featureId?: string
): AppError {
  return new AppError(code, `${featureId ? `${featureId} ` : ''}${path}: ${reason}`, undefined, {
    path,
    ...(featureId ? { featureId } : {}),
  })
}

/** 键不受安装位置、版本或代次影响，每个分量均使用清单的身份校验。 */
export function featureContributionKey(
  featureId: string,
  kind: FeatureContributionKind,
  localId: string
): string {
  if (!FeatureId.safeParse(featureId).success)
    throw manifestError('VALIDATION', 'featureId', 'Feature 身份无效')
  if (!FeatureContributionPoints.kinds.includes(kind))
    throw manifestError('VALIDATION', 'kind', '未知贡献种类')
  if (!LocalId.safeParse(localId).success)
    throw manifestError('VALIDATION', 'localId', '局部贡献身份无效')
  return `${featureId}:${kind}:${localId}`
}

/** 版本与范围的空值或格式错误不能被当作通配范围。 */
export function satisfiesFeatureVersion(version: string, range: string): boolean {
  return (
    FeatureVersion.safeParse(version).success &&
    FeatureVersionRange.safeParse(range).success &&
    satisfies(version, range)
  )
}

/** 把解析器的数组下标和字段名转换为作者可定位的清单路径。 */
function fieldPath(parts: readonly PropertyKey[]): string {
  return (
    parts.reduce<string>(
      (path, part) =>
        typeof part === 'number'
          ? `${path}[${part}]`
          : path
            ? `${path}.${String(part)}`
            : String(part),
      ''
    ) || 'feature.json'
  )
}

/** 统一作者清单与本地化字段的错误路径与 Feature 身份。 */
export function parseFeatureFields<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const path = issue.code === 'unrecognized_keys' ? [...issue.path, issue.keys[0]] : issue.path
    const id = input !== null && typeof input === 'object' && 'id' in input ? input.id : undefined
    throw manifestError('VALIDATION', fieldPath(path), issue.message, FeatureId.safeParse(id).data)
  }
  return parsed.data
}
