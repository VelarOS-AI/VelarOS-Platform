import { t as inspect, x as extract } from 'tar'
import { AppError } from '@velaros-ai/velaros/core/error'
import { PluginLimits, isPortableFeaturePath } from './FeatureArchivePolicy.js'

/** 调用方校验归档摘要，提供独占空目录，并在失败后清理。 */
export async function extractOfficialFeature(
  archive: string,
  content: string,
  signal: AbortSignal,
  installing?: () => void
): Promise<void> {
  signal.throwIfAborted()
  let expanded = 0
  let count = 0
  const names = new Set<string>()
  let failure: AppError | undefined
  // 先完整核验路径和类型再解压；不允许链接、设备文件及重复覆盖。
  await inspect({
    file: archive,
    strict: true,
    onReadEntry: (entry) => {
      if (failure) return
      const path = entry.path.replace(/^\.\//u, '').replace(/\/$/u, '')
      const key = path.normalize('NFC').toLowerCase()
      expanded += entry.size
      count++
      if (
        !isPortableFeaturePath(path) ||
        !['File', 'Directory'].includes(entry.type) ||
        names.has(key) ||
        expanded > PluginLimits.expandedBytes ||
        count > PluginLimits.files
      )
        failure ??= new AppError(
          'VALIDATION',
          'Plugin archive contains unsafe entries or exceeds limits'
        )
      if (!failure) names.add(key)
      if (signal.aborted) failure ??= new AppError('CANCELLED', 'Plugin installation was cancelled')
    },
  })
  if (failure) throw failure
  signal.throwIfAborted()
  installing?.()
  await extract({
    file: archive,
    cwd: content,
    strict: true,
    noChmod: false,
    preservePaths: false,
  })
  signal.throwIfAborted()
}
