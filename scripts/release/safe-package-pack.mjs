// 用途：将基础包合并和依赖内嵌接入共享安全打包器。
import { execFileSync } from 'node:child_process'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { safePackPackage as pack } from '../../engineering/lib/packagePack.mjs'
export { runGuardedCommand, windowsTaskkillArguments } from '../../engineering/lib/packagePack.mjs'
import { stageBundledPackage } from './bundled-dependencies.mjs'
import { stageUnifiedPlatformPackage } from './unified-platform-package.mjs'

async function stage(resolvedPackageDirectory, manifest, distribution) {
  if (manifest.name === '@velaros-ai/engineering') {
    const packageDirectory = await mkdtemp(join(tmpdir(), 'velaros-engineering-'))
    const cleanup = () => rm(packageDirectory, { recursive: true, force: true })
    try {
      for (const file of ['package.json', 'bin', 'lib', 'THIRD_PARTY_NOTICES.md']) {
        await cp(join(resolvedPackageDirectory, file), join(packageDirectory, file), {
          recursive: true,
        })
      }
      execFileSync(
        process.execPath,
        [
          join(import.meta.dirname, '../../node_modules/typescript/bin/tsc'),
          '-p',
          join(resolvedPackageDirectory, 'tsconfig.json'),
          '--outDir',
          join(packageDirectory, 'dist'),
        ],
        { stdio: 'inherit' }
      )
      return { packageDirectory, cleanup }
    } catch (error) {
      await cleanup()
      throw error
    }
  }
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
