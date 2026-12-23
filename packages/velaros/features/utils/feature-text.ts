import { z } from 'zod'

import type { FeatureText, LocalizedFeatureText } from '../types/manifest.js'
import { manifestError, parseFeatureFields } from './manifest-fields.js'

/** 使用宿主 Intl 的标准语言标签规则，同时归一大小写和语言别名。 */
function canonicalLocale(tag: string): string | undefined {
  try {
    return Intl.getCanonicalLocales(tag)[0]
  } catch {
    return undefined
  }
}

const Locale = z
  .string()
  .refine((tag) => canonicalLocale(tag) !== undefined, '需要 BCP 47 语言标签')
const Nonempty = z.string().refine((text) => text.trim().length > 0, '文案不能为空')
const TextPair = z.strictObject({ name: Nonempty, description: Nonempty })
// Zod record 会略过 __proto__，需要在读取语言键之前拒绝它。
const Translations: z.ZodType<Record<string, FeatureText>> = z
  .unknown()
  .refine(
    (value) => !(value && typeof value === 'object' && Object.hasOwn(value, '__proto__')),
    '无效的语言标签 __proto__'
  )
  .pipe(z.record(Locale, TextPair))

/** 可展开到 v1、v2 及目录记录的 Zod 对象，跨字段约束由 validateFeatureText 检查。 */
export const featureLocalizationFields = Object.freeze({
  defaultLocale: Locale.optional(),
  translations: Translations.optional(),
})
const LocalizedText = z.object({ ...TextPair.shape, ...featureLocalizationFields })

/** 已通过字段 schema 的文案按规范语言码索引；原文在同语种回退时优先。 */
export function validateParsedFeatureText(
  feature: LocalizedFeatureText,
  id?: string
): Map<string, FeatureText> {
  if (!feature.description.trim())
    throw manifestError('VALIDATION', 'description', '文案不能为空', id)
  const entries = new Map<string, FeatureText>()
  if (feature.defaultLocale !== undefined)
    entries.set(Intl.getCanonicalLocales(feature.defaultLocale)[0], {
      name: feature.name,
      description: feature.description,
    })
  for (const [tag, text] of Object.entries(feature.translations ?? {})) {
    const canonical = Intl.getCanonicalLocales(tag)[0]
    if (entries.has(canonical))
      throw manifestError('CONFLICT', `translations.${tag}`, `语言标签 ${canonical} 已声明`, id)
    entries.set(canonical, text)
  }
  return entries
}

/** 从已解码的宿主或作者记录校验完整文案，其他顶层字段由调用方的 schema 管理。 */
export function validateFeatureText(feature: unknown): void {
  validateParsedFeatureText(parseFeatureFields(LocalizedText, feature))
}

/** 发布方或宿主确认来源后调用；按显式语言标签检查中英文覆盖。 */
export function assertBilingualFeature(feature: unknown): void {
  const entries = validateParsedFeatureText(parseFeatureFields(LocalizedText, feature))
  const languages = new Set(Array.from(entries.keys(), (tag) => tag.split('-')[0]))
  for (const language of ['zh', 'en']) {
    if (!languages.has(language))
      throw manifestError('VALIDATION', 'translations', `缺少 ${language} 文案`)
  }
}

/** 先精确匹配，再按主语言匹配原文、通用译文或稳定排序的地区译文，最后返回原文。 */
export function resolveFeatureText(feature: LocalizedFeatureText, locale: string): FeatureText {
  const original = { name: feature.name, description: feature.description }
  if (feature.defaultLocale === undefined && feature.translations === undefined) return original
  const entries = validateParsedFeatureText(parseFeatureFields(LocalizedText, feature))
  const tag = canonicalLocale(locale)
  if (!tag) return original
  const exact = entries.get(tag)
  if (exact) return exact
  const language = tag.split('-')[0]
  if (feature.defaultLocale && canonicalLocale(feature.defaultLocale)?.split('-')[0] === language)
    return original
  const matching = [...entries.keys()].sort().find((key) => key.split('-')[0] === language)
  return matching ? entries.get(matching)! : original
}
