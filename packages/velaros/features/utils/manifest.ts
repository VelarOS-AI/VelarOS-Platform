import { z } from 'zod'

import { FeatureCategories, FeatureContributionPoints } from '../contract/constants.js'
import type { FeatureManifestV2 } from '../types/manifest.js'
import {
  ArchivePath,
  dependencyContextId,
  FeatureId,
  FeatureModuleName,
  FeatureVersion,
  FeatureVersionRange,
  LocalId,
  manifestError,
  OperationName,
  parseFeatureFields,
  When,
} from './manifest-fields.js'

import { featureLocalizationFields, validateParsedFeatureText } from './feature-text.js'

const Label = z.string().refine((value) => value.trim().length > 0, '需要非空的展示名称')
const Page = z.strictObject({
  id: LocalId,
  label: Label,
  slot: z.enum(FeatureContributionPoints.pageSlots),
  view: ArchivePath.regex(/\.html?$/iu, '页面需要归档内的 HTML 文件'),
  when: When.optional(),
})
const InputBinding = z.strictObject({
  from: z.enum(Object.values(FeatureContributionPoints.actionInputs)),
})
const ActionInput = z
  .unknown()
  .refine(
    (input) => !(input && typeof input === 'object' && Object.hasOwn(input, '__proto__')),
    '保留字段名'
  )
  .pipe(z.record(OperationName, InputBinding))
const Action = z.strictObject({
  id: LocalId,
  label: Label,
  slot: z.enum(FeatureContributionPoints.actionSlots),
  call: z.strictObject({
    featureId: FeatureId.optional(),
    module: FeatureModuleName,
    operation: OperationName,
  }),
  input: ActionInput.optional(),
  result: z.enum(FeatureContributionPoints.actionResults).optional(),
  when: When.optional(),
})
const Api = z.strictObject({
  id: LocalId,
  label: Label,
  call: z.strictObject({ module: FeatureModuleName, operation: OperationName }),
})
const Service = z.strictObject({
  id: LocalId,
  entry: ArchivePath,
  start: z.enum(FeatureContributionPoints.serviceStarts),
  exclusiveKey: LocalId.optional(),
})
const Runtime = z.strictObject({
  packages: z.array(FeatureId).optional(),
  modules: z
    .array(z.strictObject({ module: FeatureModuleName, entry: ArchivePath, contract: ArchivePath }))
    .optional(),
  hostCapabilities: z
    .array(z.string().regex(/^(?:velaros:|project:language:)[a-z][a-z0-9-]*$/u))
    .optional(),
  sdkCapabilities: z.array(z.string().regex(/^velaros:[a-z][a-z0-9-]*$/u)).optional(),
})
const Manifest = z.strictObject({
  schemaVersion: z.literal(2),
  category: z.enum(FeatureCategories).optional(),
  id: FeatureId,
  name: Label,
  description: z.string(),
  ...featureLocalizationFields,
  version: FeatureVersion,
  hostApi: FeatureVersionRange,
  prompt: z.string().optional(),
  instructions: ArchivePath.optional(),
  permissions: z.array(LocalId).optional(),
  runtime: Runtime.optional(),
  contributes: z
    .strictObject({
      pages: z.array(Page).optional(),
      api: z.array(Api).optional(),
      actions: z.array(Action).optional(),
      services: z.array(Service).optional(),
    })
    .optional(),
  featureDependencies: z
    .array(
      z.strictObject({
        id: FeatureId,
        version: FeatureVersionRange,
        optional: z.boolean().optional(),
      })
    )
    .optional(),
}) satisfies z.ZodType<FeatureManifestV2>

/** 在安装单包时即可定位同一命名空间内的重复声明。 */
function checkUnique(values: readonly string[] | undefined, path: string, id: string): void {
  const seen = new Set<string>()
  for (const [index, value] of (values ?? []).entries()) {
    if (seen.has(value))
      throw manifestError('CONFLICT', `${path}[${index}]`, `重复声明 ${value}`, id)
    seen.add(value)
  }
}

/** 只接受作者字段；信任与安装状态必须由宿主提供。 */
export function parseFeatureManifest(input: unknown): FeatureManifestV2 {
  const manifest = parseFeatureFields(Manifest, input)
  if (manifest.defaultLocale !== undefined || manifest.translations !== undefined)
    validateParsedFeatureText(manifest, manifest.id)
  const { id, contributes, runtime, featureDependencies } = manifest
  checkUnique(
    contributes?.pages?.map((item) => item.id),
    'contributes.pages',
    id
  )
  checkUnique(
    contributes?.actions?.map((item) => item.id),
    'contributes.actions',
    id
  )
  checkUnique(
    contributes?.services?.map((item) => item.id),
    'contributes.services',
    id
  )
  checkUnique(
    runtime?.modules?.map((item) => item.module),
    'runtime.modules',
    id
  )
  checkUnique(
    contributes?.api?.map((item) => item.id),
    'contributes.api',
    id
  )
  for (const [index, item] of (contributes?.api ?? []).entries()) {
    if (!runtime?.modules?.some((module) => module.module === item.call.module))
      throw manifestError(
        'VALIDATION',
        `contributes.api[${index}].call.module`,
        '需要本包声明的模块',
        id
      )
  }
  checkUnique(runtime?.packages, 'runtime.packages', id)
  checkUnique(runtime?.hostCapabilities, 'runtime.hostCapabilities', id)
  checkUnique(runtime?.sdkCapabilities, 'runtime.sdkCapabilities', id)
  checkUnique(manifest.permissions, 'permissions', id)
  const dependencyIds = featureDependencies?.map((item) => item.id) ?? []
  checkUnique(dependencyIds, 'featureDependencies', id)
  if (dependencyIds.includes(id))
    throw manifestError('CONFLICT', 'featureDependencies', 'Feature 引用了自身', id)
  const dependencies = new Set(dependencyIds)
  for (const group of ['pages', 'actions'] as const) {
    for (const [index, item] of (contributes?.[group] ?? []).entries()) {
      const dependency = dependencyContextId(item.when)
      if (dependency && !dependencies.has(dependency))
        throw manifestError(
          'VALIDATION',
          `contributes.${group}[${index}].when`,
          `未声明依赖 ${dependency}`,
          id
        )
    }
  }
  for (const [index, action] of (contributes?.actions ?? []).entries()) {
    const path = `contributes.actions[${index}]`
    const provider = action.call.featureId
    if (provider && provider !== id && !dependencies.has(provider))
      throw manifestError('VALIDATION', `${path}.call.featureId`, `未声明依赖 ${provider}`, id)
    for (const [name, binding] of Object.entries(action.input ?? {})) {
      if (binding.from !== FeatureContributionPoints.actionInputs[action.slot])
        throw manifestError(
          'VALIDATION',
          `${path}.input.${name}.from`,
          `${action.slot} 不提供 ${binding.from}`,
          id
        )
    }
  }
  return manifest
}
