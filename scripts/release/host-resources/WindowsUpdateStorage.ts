import * as nodeFs from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

// 更新备份含有实体 app.asar，回收时不能让 Electron 将其展开成虚拟目录。
export const updateFiles = process.versions['electron']
  ? (createRequire(import.meta.url)('original-fs') as { promises: typeof nodeFs }).promises
  : nodeFs

export async function readHelperRecord(directory: string, name: string): Promise<unknown> {
  try {
    return JSON.parse(await updateFiles.readFile(join(directory, name), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
