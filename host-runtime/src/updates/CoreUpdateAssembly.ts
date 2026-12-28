import type { Nullable } from '../contracts/Common.js'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { type FileHandle, lstat, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { promisify } from 'node:util'
import { inflateRawSync } from 'node:zlib'

import { Log } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { openPromise } from 'yauzl'

import {
  CoreUpdateBlockSize,
  CoreUpdateMaximumFileSize,
  FrameworkHeaderBytes,
  FrameworkTailBytes,
  FrameworkReplacementBytes,
  type CoreUpdateReuseEntry,
  hashCoreUpdateBlocks,
} from './CoreUpdateReuse.js'

const zipSingleFile = promisify(execFile)
const log = Log.tag('CoreUpdateAssembly')

interface CoreUpdateAssemblyOptions {
  readonly app: string
  readonly entries: readonly CoreUpdateReuseEntry[]
  readonly fetchArtifact: (init: RequestInit) => Promise<Response>
  readonly signal: AbortSignal
  readonly onProgress: (assembledBytes: number) => void
}

interface LocalBytes {
  readonly path: string
  readonly offset: number
  readonly size: number
}

interface ReusableRange {
  start: number
  end: number
}

async function compressWithReleasedFrameworkEdges(
  source: string,
  sourceSize: number,
  temporaryZip: string,
  entry: CoreUpdateReuseEntry,
  signal: AbortSignal
): Promise<Nullable<LocalBytes>> {
  const replacement = entry.frameworkReplacement
  const middleEnd = entry.sourceSize - FrameworkTailBytes
  if (!replacement || sourceSize < middleEnd) return null

  const repaired = temporaryZip + '.framework'
  try {
    const edges = inflateRawSync(Buffer.from(replacement.compressedEdges, 'base64'), {
      maxOutputLength: FrameworkReplacementBytes,
    })
    if (edges.length !== FrameworkReplacementBytes) return null

    const middle = createHash('sha256')
    async function* releasedBytes() {
      yield edges.subarray(0, FrameworkHeaderBytes)
      for await (const chunk of createReadStream(source, {
        start: FrameworkHeaderBytes,
        end: middleEnd - 1,
        signal,
      })) {
        middle.update(chunk)
        yield chunk
      }
      yield edges.subarray(FrameworkHeaderBytes)
    }
    await pipeline(Readable.from(releasedBytes()), createWriteStream(repaired, { flags: 'wx' }), {
      signal,
    })
    if (middle.digest('hex') !== replacement.middleSha256) return null
    return await compressLocalFile(repaired, temporaryZip, entry, signal)
  } catch (error) {
    signal.throwIfAborted()
    log.debug('无法按发布包重组 Electron Framework，继续检查原始文件', { error })
    return null
  } finally {
    await rm(repaired, { force: true })
  }
}

async function localEntryBytes(
  app: string,
  entry: CoreUpdateReuseEntry,
  temporaryZip: string,
  signal: AbortSignal
): Promise<Nullable<LocalBytes>> {
  const source = join(app, entry.path)
  const info = await lstat(source)
  if (
    !info.isFile() ||
    info.size <= 0 ||
    info.size > CoreUpdateMaximumFileSize ||
    (await realpath(source)) !== source
  ) {
    return null
  }
  if (entry.method === 0) return { path: source, offset: 0, size: info.size }
  const repaired = await compressWithReleasedFrameworkEdges(
    source,
    info.size,
    temporaryZip,
    entry,
    signal
  )
  if (repaired) return repaired
  await rm(temporaryZip, { force: true })
  return compressLocalFile(source, temporaryZip, entry, signal)
}

/** 只有压缩后字节相同的块才能复用，相邻匹配块合并为一次读取。 */
async function findReusableRanges(
  local: LocalBytes,
  entry: CoreUpdateReuseEntry,
  signal: AbortSignal
): Promise<ReusableRange[]> {
  const length = Math.min(local.size, entry.size)
  const stream = createReadStream(local.path, {
    start: local.offset,
    end: local.offset + length - 1,
    signal,
  })
  const ranges: ReusableRange[] = []
  let start = 0
  for await (const digest of hashCoreUpdateBlocks(stream)) {
    const end = Math.min(start + CoreUpdateBlockSize, length)
    if (digest === entry.blocks[start / CoreUpdateBlockSize]) {
      const previous = ranges.at(-1)
      if (previous?.end === start) previous.end = end
      else ranges.push({ start, end })
    }
    start = end
  }
  return ranges
}

async function matchLocalEntry(
  app: string,
  entry: CoreUpdateReuseEntry,
  temporaryZip: string,
  signal: AbortSignal
) {
  const local = await localEntryBytes(app, entry, temporaryZip, signal)
  if (!local) return null
  return { local, ranges: await findReusableRanges(local, entry, signal) }
}

/** macOS 的 electron-builder ZIP 使用系统 Info-ZIP 的等级 7。 */
async function compressLocalFile(
  source: string,
  output: string,
  entry: CoreUpdateReuseEntry,
  signal: AbortSignal
): Promise<Nullable<LocalBytes>> {
  await zipSingleFile('/usr/bin/zip', ['-q', '-j', '-7', output, source], {
    env: { ...process.env, ZIPOPT: '' },
    timeout: 60_000,
    signal,
  })
  const zip = await openPromise(output)
  try {
    for await (const member of zip.eachEntry()) {
      if (member.compressionMethod !== entry.method || member.compressedSize <= 0) return null
      const { fileDataStart } = await zip.readLocalFileHeaderPromise(member, { minimal: true })
      return { path: output, offset: fileDataStart, size: member.compressedSize }
    }
    return null
  } finally {
    zip.close()
  }
}

export async function writeUpdateChunk(file: FileHandle, chunk: Uint8Array, offset: number) {
  let written = 0
  while (written < chunk.byteLength) {
    const result = await file.write(chunk, written, chunk.byteLength - written, offset + written)
    if (result.bytesWritten === 0) throw new AppError('UNAVAILABLE', 'Update file write stalled.')
    written += result.bytesWritten
  }
  return offset + written
}

async function appendSpan(
  file: FileHandle,
  stream: Readable,
  start: number,
  end: number,
  options: CoreUpdateAssemblyOptions
) {
  let cursor = start
  for await (const chunk of stream) {
    const bytes = chunk as Buffer
    options.signal.throwIfAborted()
    if (cursor + bytes.byteLength > end)
      throw new AppError('SECURITY', 'Core update segment exceeds its declared size.')
    cursor = await writeUpdateChunk(file, bytes, cursor)
    options.onProgress(cursor)
  }
  if (cursor !== end) throw new AppError('NETWORK', 'Core update segment is incomplete.')
}

async function downloadSpan(
  file: FileHandle,
  start: number,
  end: number,
  size: number,
  options: CoreUpdateAssemblyOptions
) {
  if (start === end) return
  const range = `bytes ${start}-${end - 1}/${size}`
  const response = await options.fetchArtifact({
    headers: { Range: `bytes=${start}-${end - 1}`, 'Accept-Encoding': 'identity' },
    signal: options.signal,
  })
  if (
    response.status !== 206 ||
    response.headers.get('content-range') !== range ||
    !response.body
  ) {
    await response.body?.cancel()
    throw new AppError('UNAVAILABLE', 'The update server did not return the requested byte range.')
  }
  const stream = Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>, {
    signal: options.signal,
  })
  await appendSpan(file, stream, start, end, options)
}

/** 顺序写入同一缓存前缀，暂停后可以从已写入的位置继续。 */
export async function assembleCoreUpdate(
  file: FileHandle,
  partialPath: string,
  start: number,
  size: number,
  options: CoreUpdateAssemblyOptions
): Promise<boolean> {
  const app = await realpath(options.app)
  const temporary = await mkdtemp(join(dirname(partialPath), 'core-reuse-'))
  try {
    let cursor = start
    let reused = false
    for (const entry of options.entries) {
      options.signal.throwIfAborted()
      const end = entry.start + entry.size
      if (end <= cursor) continue
      const temporaryZip = join(temporary, `${entry.start}.zip`)
      const match = await matchLocalEntry(app, entry, temporaryZip, options.signal).catch(
        (error: unknown) => {
          options.signal.throwIfAborted()
          log.debug('本机核心文件无法复用，将下载目标字节', { path: entry.path, error })
          return null
        }
      )
      if (match) {
        const { local, ranges } = match
        for (const range of ranges) {
          const rangeEnd = entry.start + range.end
          if (rangeEnd <= cursor) continue
          const copyStart = Math.max(cursor, entry.start + range.start)
          await downloadSpan(file, cursor, copyStart, size, options)
          const stream = createReadStream(local.path, {
            start: local.offset + copyStart - entry.start,
            end: local.offset + range.end - 1,
            signal: options.signal,
          })
          await appendSpan(file, stream, copyStart, rangeEnd, options)
          cursor = rangeEnd
          reused = true
        }
      }
      await rm(temporaryZip, { force: true })
    }
    if (reused) await downloadSpan(file, cursor, size, size, options)
    return reused
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}
