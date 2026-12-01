import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  type WriteFileOptions,
  writeFileSync,
} from 'node:fs'
import { type FileHandle, link, mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { Log } from '@velaros-ai/core/logger'
import { TimerScope } from '@velaros-ai/core/utils/TimerScope'

import type {
  AtomicFileWriteContent,
  AtomicFileWriteOptions,
  AtomicJsonFileWriteOptions,
  AtomicTextFileWriteOptions,
} from '../../types/file-persistence.js'
import { readErrnoCode } from '../data/errors.js'
import { isUndefined } from '../data/typeGuards.js'
import { CoreTuning } from '../tuning.js'

const log = Log.tag('FilePersistence')
const DefaultEncoding: BufferEncoding = 'utf-8'
const WindowsRenameRetryDelaysMs = [20, 40, 80, 160] as const

/** 把持久化选项转换成文件写入选项。 */
function toWriteFileOptions(options: AtomicTextFileWriteOptions = {}): WriteFileOptions {
  return {
    encoding: options.encoding ?? DefaultEncoding,
    mode: options.mode,
  }
}

/** 在目标文件旁生成唯一暂存路径。 */
function createAtomicTempPath(filePath: string): string {
  return `${filePath}.${process.pid}.${randomUUID()}.tmp`
}

/** Windows 共享读取或文件扫描可能短暂占用目标；只重试原子替换，不删除正式文件或重写临时正文。 */
async function publishAtomicFile(
  tmpPath: string,
  filePath: string,
  signal?: AbortSignal
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    try {
      await rename(tmpPath, filePath)
      return
    } catch (error) {
      const code = readErrnoCode(error)
      const delay = WindowsRenameRetryDelaysMs[attempt]
      if (
        process.platform !== 'win32' ||
        isUndefined(delay) ||
        (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')
      )
        throw error
      await TimerScope.sleep(delay)
    }
  }
}

/**
 * 原子写文件：先写同目录临时文件，再 rename 覆盖正式文件。
 * 这样进程在写入中途退出时，正式文件不会留下半截内容。
 */
async function writeFileAtomically(
  filePath: string,
  content: AtomicFileWriteContent,
  options: AtomicFileWriteOptions = {}
): Promise<void> {
  const { signal } = options
  signal?.throwIfAborted()
  await mkdir(dirname(filePath), { recursive: true })
  signal?.throwIfAborted()
  const tmpPath = createAtomicTempPath(filePath)
  try {
    await writeFile(tmpPath, content, toWriteFileOptions(options))
    await publishAtomicFile(tmpPath, filePath, signal)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch((cleanupError) => {
      log.warn('原子写入失败后清理临时文件失败', {
        cleanupError,
        tmpPath,
      })
    })
    throw error
  }
}

/** 同步版原子写文件，用于窗口关闭前必须阻塞落盘的 sendSync/beforeunload 流程。 */
function writeFileAtomicallySync(
  filePath: string,
  content: AtomicFileWriteContent,
  options: AtomicTextFileWriteOptions = {}
): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = createAtomicTempPath(filePath)
  try {
    writeFileSync(tmpPath, content, toWriteFileOptions(options))
    renameSync(tmpPath, filePath)
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true })
    } catch (cleanupError) {
      log.warn('原子写入失败后清理临时文件失败', {
        cleanupError,
        tmpPath,
      })
    }
    throw error
  }
}

/** 异步写入并刷新独占临时普通文件，以硬链接发布；已存在返回 false，绝不覆盖或跟随目标链接。 */
async function writeFileOnce(
  filePath: string,
  content: AtomicFileWriteContent,
  options: AtomicTextFileWriteOptions = {}
): Promise<boolean> {
  await mkdir(dirname(filePath), { recursive: true })
  const tmpPath = createAtomicTempPath(filePath)
  let handle: FileHandle | undefined
  try {
    handle = await open(tmpPath, 'wx', options.mode ?? CoreTuning.privateFileMode)
    await handle.writeFile(content, toWriteFileOptions(options))
    await handle.sync()
    await handle.close()
    handle = undefined
    try {
      await link(tmpPath, filePath)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw error
    }
  } finally {
    try {
      if (!isUndefined(handle)) await handle.close()
    } finally {
      await rm(tmpPath, { force: true }).catch((error) => {
        log.warn('独占创建后清理暂存文件失败', { error, tmpPath })
      })
    }
  }
}

/** 完整写入并刷新临时文件后，以硬链接一次性发布；目标已存在时返回 false，绝不覆盖。 */
function writeFileOnceSync(
  filePath: string,
  content: AtomicFileWriteContent,
  options: AtomicTextFileWriteOptions = {}
): boolean {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = createAtomicTempPath(filePath)
  let descriptor: number | undefined
  try {
    descriptor = openSync(tmpPath, 'wx', options.mode ?? CoreTuning.privateFileMode)
    writeFileSync(descriptor, content, toWriteFileOptions(options))
    fsyncSync(descriptor)
    closeSync(descriptor)
    descriptor = undefined
    try {
      linkSync(tmpPath, filePath)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw error
    }
  } finally {
    try {
      if (!isUndefined(descriptor)) closeSync(descriptor)
    } finally {
      try {
        rmSync(tmpPath, { force: true })
      } catch (error) {
        log.warn('独占创建后清理暂存文件失败', { error, tmpPath })
      }
    }
  }
}

/** 异步原子发布文本。 */
async function writeTextFileAtomically(
  filePath: string,
  content: string,
  options: AtomicTextFileWriteOptions = {}
): Promise<void> {
  await writeFileAtomically(filePath, content, options)
}

/** 同步原子发布文本。 */
function writeTextFileAtomicallySync(
  filePath: string,
  content: string,
  options: AtomicTextFileWriteOptions = {}
): void {
  writeFileAtomicallySync(filePath, content, options)
}

/** 按给定缩进和末尾换行序列化 JSON。 */
function serializeJsonFileContent<T>(payload: T, options: AtomicJsonFileWriteOptions = {}): string {
  const content = JSON.stringify(payload, null, options.space)
  return options.trailingNewline ? `${content}\n` : content
}

/** 异步原子发布 JSON 文件。 */
async function writeJsonFileAtomically<T>(
  filePath: string,
  payload: T,
  options: AtomicJsonFileWriteOptions = {}
): Promise<void> {
  await writeTextFileAtomically(filePath, serializeJsonFileContent(payload, options), options)
}

/** 同步原子发布 JSON 文件。 */
function writeJsonFileAtomicallySync<T>(
  filePath: string,
  payload: T,
  options: AtomicJsonFileWriteOptions = {}
): void {
  writeTextFileAtomicallySync(filePath, serializeJsonFileContent(payload, options), options)
}

export {
  writeFileAtomically,
  writeFileAtomicallySync,
  writeFileOnce,
  writeFileOnceSync,
  writeJsonFileAtomically,
  writeJsonFileAtomicallySync,
  writeTextFileAtomically,
  writeTextFileAtomicallySync,
}
export type { AtomicFileWriteContent, AtomicJsonFileWriteOptions, AtomicTextFileWriteOptions }
