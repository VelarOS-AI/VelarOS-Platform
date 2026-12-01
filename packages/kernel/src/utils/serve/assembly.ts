import { KernelModuleIsolations } from '../../contract/constants'
import type { KernelModuleDefinition, KernelModuleIsolationAdapter } from '../../contract/requires'

/** 按本次装配支持的隔离形态区分可激活模块与需要跳过的模块。 */
export function partitionDaemonModules(
  modules: readonly KernelModuleDefinition[],
  adapters: readonly KernelModuleIsolationAdapter[]
) {
  const supported = new Set([
    KernelModuleIsolations.inProcess,
    ...adapters.map(({ isolation }) => isolation),
  ])
  const activatable: KernelModuleDefinition[] = []
  const skipped: KernelModuleDefinition[] = []
  for (const module of modules) {
    const target = supported.has(module.manifest.isolation) ? activatable : skipped
    target.push(module)
  }
  return { activatable, skipped }
}
