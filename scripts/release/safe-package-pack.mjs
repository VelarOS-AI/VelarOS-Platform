// 用途：将基础包合并和依赖内嵌接入共享安全打包器。
import { safePackPackage as pack } from '../../engineering/lib/packagePack.mjs'
export { runGuardedCommand, windowsTaskkillArguments } from '../../engineering/lib/packagePack.mjs'
import { stageBundledPackage } from './bundled-dependencies.mjs'
import { stageUnifiedPlatformPackage } from './unified-platform-package.mjs'

async function stage(resolvedPackageDirectory, manifest, distribution) {
  const unified = await stageUnifiedPlatformPackage(
    resolvedPackageDirectory,
    manifest,
    distribution
  )
  let staged
  try {
    staged = await stageBundledPackage(
      unified?.packageDirectory ?? resolvedPackageDirectory,
      unified?.manifest ?? manifest,
      resolvedPackageDirectory,
      unified?.dependencyDirectories
    )
    return {
      packageDirectory:
        staged?.packageDirectory ?? unified?.packageDirectory ?? resolvedPackageDirectory,
      async cleanup() {
        try {
          await staged?.cleanup()
        } finally {
          await unified?.cleanup()
        }
      },
    }
  } catch (error) {
    await unified?.cleanup()
    throw error
  }
}

export function safePackPackage(options) {
  return pack(options, stage)
}
