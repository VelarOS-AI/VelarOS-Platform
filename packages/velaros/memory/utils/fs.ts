/** 记忆文件的存在检查、分批读取、删除与写锁；「不存在」按正常结果交回。 */

import { isUtf8 } from 'node:buffer'
import { access, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { isPresent, Log, readErrnoCode } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'

import { memoryFileName, memoryIdOfFile } from './entry-file.js'
import { MemoryTuning } from './tuning.js'

/** 仅检查路径是否存在，缺席才交回 false。 */
export async function memoryPathExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch (error) {
    if (readErrnoCode(error) === 'ENOENT') return false
    throw error
  }
}

/** 列一个目录下的名字；目录还不存在时交回空的。 */
/** 只读取当前作用域文件名，回收候选无需打开普通记忆正文。 */
export async function readDirectoryNames(directory: string): Promise<string[]> {
  return readdir(directory).catch((error: unknown) => {
    if (readErrnoCode(error) === 'ENOENT') return []
    throw error
  })
}

/** 只列一个目录下的子目录名，普通文件不算；目录还不存在时交回空的。 */
export async function readSubdirectoryNames(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if (readErrnoCode(error) === 'ENOENT') return []
    throw error
  })
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
}

/** 严格读取 UTF-8 小文本，保留 BOM 供原始版本核验；非法字节拒绝，不存在才交回 null。 */
export async function readTextIfExists(
  path: string,
  signal?: AbortSignal
): Promise<Nullable<string>> {
  try {
    const bytes = await readFile(path, { signal })
    if (!isUtf8(bytes)) throw new AppError('VALIDATION', `记忆文件不是有效 UTF-8：${path}`)
    return bytes.toString('utf8')
  } catch (error) {
    signal?.throwIfAborted()
    if (readErrnoCode(error) === 'ENOENT') return null
    throw error
  }
}

/** 逐批读取作用域内的记忆；列目录之后被删除的条目不计入结果。 */
export async function* readMemoryEntries(
  directory: string,
  signal?: AbortSignal,
  manual?: true | 'recent' | readonly string[]
): AsyncGenerator<{ id: string; raw: string }> {
  signal?.throwIfAborted()
  // 已交付条目按身份重读，不再列目录。自动条目必须走带状态校验的定向读取。
  let ids = (
    Array.isArray(manual)
      ? manual.slice(0, MemoryTuning.manualCandidates).map(memoryFileName)
      : await readDirectoryNames(directory)
  )
    .map(memoryIdOfFile)
    .filter(isPresent)
  if (manual) {
    if (manual !== 'recent') ids = ids.filter((id) => !id.startsWith('auto-'))
    if (!Array.isArray(manual) && ids.length > MemoryTuning.manualCandidates) {
      const modified = new Map<string, number>()
      for (let start = 0; start < ids.length; start += MemoryTuning.readBatchSize) {
        signal?.throwIfAborted()
        await Promise.all(
          ids.slice(start, start + MemoryTuning.readBatchSize).map(async (id) => {
            try {
              modified.set(id, (await stat(join(directory, memoryFileName(id)))).mtimeMs)
            } catch (error) {
              if (readErrnoCode(error) !== 'ENOENT') throw error
            }
          })
        )
      }
      ids = ids
        .sort((a, b) => (modified.get(b) ?? 0) - (modified.get(a) ?? 0))
        .slice(0, MemoryTuning.manualCandidates)
    }
  }
  for (let offset = 0; offset < ids.length; offset += MemoryTuning.readBatchSize) {
    signal?.throwIfAborted()
    const batch = ids.slice(offset, offset + MemoryTuning.readBatchSize)
    const entries = await Promise.all(
      batch.map(async (id) => ({
        id,
        raw: await readTextIfExists(join(directory, memoryFileName(id)), signal),
      }))
    )
    for (const { id, raw } of entries) {
      signal?.throwIfAborted()
      if (isPresent(raw)) yield { id, raw }
    }
  }
}

/** 删一个文件，交回删没删：本来就不存在时是 false。 */
export async function removeFileIfExists(path: string): Promise<boolean> {
  return rm(path).then(
    () => true,
    (error: unknown) => {
      if (readErrnoCode(error) === 'ENOENT') return false
      throw error
    }
  )
}

/** 同一磁盘条目的跨实例/进程互斥；冲突立即返回，调用方重读后重试，不自动夺取可能仍活跃的锁。 */
export async function withMemoryWriteLock<T>(
  path: string,
  action: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  signal?.throwIfAborted()
  const lock = `${path}.lock`
  try {
    await mkdir(lock)
  } catch (error) {
    if (readErrnoCode(error) === 'EEXIST')
      throw new AppError(
        'CONFLICT',
        '这条记忆正在被修改，或先前进程留下了写锁；确认写者状态后重读并重试'
      )
    throw error
  }
  try {
    signal?.throwIfAborted()
    return await action()
  } finally {
    await rm(lock, { recursive: true, force: true }).catch((error: unknown) => {
      Log.tag('MemoryFile').warn('write lock cleanup failed', { error })
    })
  }
}
