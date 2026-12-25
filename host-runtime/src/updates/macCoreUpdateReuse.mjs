// 用途：为签名后的 macOS 核心 ZIP 记录可从本机重建的 Electron 和原生文件字节区间。
import assert from 'node:assert/strict'
import { constants } from 'node:fs'
import { openPromise } from 'yauzl'

import {
  CoreUpdateBlockSize,
  CoreUpdateReuseVersion,
  hashCoreUpdateBlocks,
  readCoreUpdateReuse,
} from './CoreUpdateReuse.js'

const ReusablePath = /^Contents\/(?:Frameworks|Resources\/app\.asar\.unpacked)\//u

/** 以已完成签名的 ZIP 为准，记录压缩后字节的实际摘要与位置。 */
export async function readMacCoreUpdateReuse(path, appName) {
  assert(/^[^/\\]+\.app$/u.test(appName), 'Expected a macOS application name')
  const prefix = `${appName}/`
  const zip = await openPromise(path, { strictFileNames: true })
  try {
    const entries = []
    for await (const entry of zip.eachEntry()) {
      const type = (entry.externalFileAttributes >>> 16) & constants.S_IFMT
      if (
        !entry.fileName.startsWith(prefix) ||
        type !== constants.S_IFREG ||
        ![0, 8].includes(entry.compressionMethod) ||
        entry.compressedSize < CoreUpdateBlockSize
      )
        continue
      const relative = entry.fileName.slice(prefix.length)
      if (!ReusablePath.test(relative)) continue
      const { fileDataStart: start } = await zip.readLocalFileHeaderPromise(entry, {
        minimal: true,
      })
      const stream = await zip.openReadStreamPromise(entry, { decodeFileData: false })
      const blocks = await Array.fromAsync(hashCoreUpdateBlocks(stream))
      entries.push({
        path: relative,
        start,
        size: entry.compressedSize,
        sourceSize: entry.uncompressedSize,
        method: entry.compressionMethod,
        blocks,
      })
    }
    if (entries.length === 0) return undefined
    const recipe = { version: CoreUpdateReuseVersion, entries }
    const validated = readCoreUpdateReuse(recipe, zip.fileSize)
    assert.equal(validated.length, entries.length, '核心 ZIP 的块清单超出边界或与 ZIP 不一致')
    return { ...recipe, entries: validated }
  } finally {
    zip.close()
  }
}
