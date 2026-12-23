import type {
  FeatureManifestV2,
  FeatureSnapshotOptions,
  FeatureSnapshotValidation,
} from '../types/manifest.js'
import { parseFeatureManifest } from './manifest.js'
import {
  dependencyContextId,
  featureContributionKey,
  FeatureVersion,
  manifestError,
  satisfiesFeatureVersion,
} from './manifest-fields.js'

/** 按兼容的已启用依赖建立边；必需依赖缺失时给出声明位置。 */
function availableDependencies(
  manifests: ReadonlyMap<string, FeatureManifestV2>
): Map<string, Set<string>> {
  const edges = new Map<string, Set<string>>()
  for (const manifest of manifests.values()) {
    const available = new Set<string>()
    for (const [index, dependency] of (manifest.featureDependencies ?? []).entries()) {
      const provider = manifests.get(dependency.id)
      if (provider && satisfiesFeatureVersion(provider.version, dependency.version))
        available.add(dependency.id)
      else if (!dependency.optional)
        throw manifestError(
          'UNAVAILABLE',
          `featureDependencies[${index}]`,
          `需要 ${dependency.id} ${dependency.version}，当前${provider ? `版本为 ${provider.version}` : '未启用'}`,
          manifest.id
        )
    }
    edges.set(manifest.id, available)
  }
  return edges
}

/** 逐层遍历已解析的必需和可选边；长依赖链不占用 JS 调用栈。 */
function checkDependencyCycles(edges: ReadonlyMap<string, Set<string>>): void {
  const finished = new Set<string>()
  for (const [root, dependencies] of edges) {
    if (finished.has(root)) continue
    const visiting = new Set([root])
    const stack = [{ id: root, dependencies: dependencies.values() }]
    while (stack.length) {
      const current = stack[stack.length - 1]
      const next = current.dependencies.next()
      if (next.done) {
        visiting.delete(current.id)
        finished.add(current.id)
        stack.pop()
      } else if (visiting.has(next.value)) {
        throw manifestError(
          'CONFLICT',
          'featureDependencies',
          `依赖环 ${[...visiting, next.value].join(' → ')}`,
          current.id
        )
      } else if (!finished.has(next.value)) {
        const children = edges.get(next.value)
        if (children) {
          visiting.add(next.value)
          stack.push({ id: next.value, dependencies: children.values() })
        }
      }
    }
  }
}

/** 报出共享名字的两个申请者，调用方可以定位冲突的提供者或服务。 */
function claim(
  owners: Map<string, string>,
  name: string,
  owner: string,
  path: string,
  featureId: string
): void {
  const existing = owners.get(name)
  if (existing && existing !== owner)
    throw manifestError('CONFLICT', path, `${name} 同时由 ${existing} 和 ${owner} 声明`, featureId)
  owners.set(name, owner)
}

/** 按全局模块名确认唯一提供者；可调用的操作必须来自宿主核实的导出目录。 */
function exportedOperations(
  manifests: ReadonlyMap<string, FeatureManifestV2>,
  options: FeatureSnapshotOptions
): Set<string> {
  const owners = new Map<string, string>()
  for (const manifest of manifests.values()) {
    for (const [index, item] of (manifest.runtime?.modules ?? []).entries()) {
      claim(owners, item.module, manifest.id, `runtime.modules[${index}].module`, manifest.id)
    }
  }
  const exports = new Set<string>()
  for (const [index, item] of (options.operations ?? []).entries()) {
    if (!manifests.has(item.featureId)) continue
    claim(owners, item.module, item.featureId, `operations[${index}].module`, item.featureId)
    exports.add(`${item.featureId}:${item.module}:${item.operation}`)
  }
  return exports
}

/** 预检保留键及服务独占资源，多贡献 slot 本身不占用独占资源。 */
function checkContributionKeys(
  manifests: ReadonlyMap<string, FeatureManifestV2>,
  options: FeatureSnapshotOptions
): void {
  const reserved = new Set(options.reservedContributionKeys)
  const exclusive = new Map<string, string>()
  for (const { id, contributes } of manifests.values()) {
    for (const [group, kind] of [
      ['pages', 'page'],
      ['api', 'api'],
      ['actions', 'action'],
      ['services', 'service'],
    ] as const) {
      for (const [index, item] of (contributes?.[group] ?? []).entries()) {
        const key = featureContributionKey(id, kind, item.id)
        if (reserved.has(key))
          throw manifestError(
            'CONFLICT',
            `contributes.${group}[${index}].id`,
            `宿主保留注册键 ${key}`,
            id
          )
      }
    }
    for (const [index, service] of (contributes?.services ?? []).entries()) {
      if (service.exclusiveKey)
        claim(
          exclusive,
          service.exclusiveKey,
          featureContributionKey(id, 'service', service.id),
          `contributes.services[${index}].exclusiveKey`,
          id
        )
    }
  }
}

/** 完整校验候选集合后才返回降级动作，绝不修改调用方持有的活动快照。 */
export function validateFeatureSnapshot(
  input: readonly FeatureManifestV2[],
  options: FeatureSnapshotOptions
): FeatureSnapshotValidation {
  if (!FeatureVersion.safeParse(options.hostApiVersion).success)
    throw manifestError('VALIDATION', 'hostApiVersion', '需要宿主的完整语义版本')
  const manifests = new Map<string, FeatureManifestV2>()
  const reserved = new Set(options.reservedFeatureIds)
  for (const candidate of input) {
    const manifest = parseFeatureManifest(candidate)
    if (reserved.has(manifest.id) || manifests.has(manifest.id))
      throw manifestError('CONFLICT', 'id', 'Feature 身份重复或由宿主保留', manifest.id)
    if (!satisfiesFeatureVersion(options.hostApiVersion, manifest.hostApi))
      throw manifestError(
        'UNAVAILABLE',
        'hostApi',
        `需要 ${manifest.hostApi}，宿主版本为 ${options.hostApiVersion}`,
        manifest.id
      )
    manifests.set(manifest.id, manifest)
  }
  checkContributionKeys(manifests, options)
  const dependencies = availableDependencies(manifests)
  checkDependencyCycles(dependencies)
  const exports = exportedOperations(manifests, options)
  const unavailable: string[] = []
  for (const { id, contributes, featureDependencies } of manifests.values()) {
    for (const [index, api] of (contributes?.api ?? []).entries()) {
      if (!exports.has(`${id}:${api.call.module}:${api.call.operation}`))
        throw manifestError('VALIDATION', `contributes.api[${index}].call`, '本包未公开该操作', id)
    }
    const available = dependencies.get(id)
    for (const [index, action] of (contributes?.actions ?? []).entries()) {
      const { module, operation } = action.call
      const owner =
        action.call.featureId ??
        featureDependencies?.find((dep) => module === `feature:${dep.id}`)?.id ??
        id
      const missingProvider = owner !== id && !available?.has(owner)
      if (!missingProvider && !exports.has(`${owner}:${module}:${operation}`)) {
        throw manifestError(
          'VALIDATION',
          `contributes.actions[${index}].call`,
          `${owner} 未公开 ${module}.${operation}`,
          id
        )
      }
      const condition = dependencyContextId(action.when)
      if (missingProvider || (condition && !available?.has(condition)))
        unavailable.push(featureContributionKey(id, 'action', action.id))
    }
  }
  return { unavailableActionKeys: unavailable.sort() }
}
