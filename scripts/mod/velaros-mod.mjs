#!/usr/bin/env bun
// VelarOS Mod v1 开发工具：确定性打包、校验与检查 `.velarmod`。
import { lstat, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, relative, resolve, sep } from 'node:path'
import { crc32, inflateRawSync } from 'node:zlib'

import JSZip from 'jszip'
import ZipDirectory from 'jszip/lib/zipEntries.js'
import zipUtf8 from 'jszip/lib/utf8.js'

import {
  parseVelarosModEnvelope,
  VelarosModManifestFileName,
} from '../../packages/kernel/src/utils/wire/mod-envelope.ts'

const ArchiveExtension = '.velarmod'
const DeterministicDate = new Date('1980-01-01T00:00:00.000Z')
const MaxArchiveBytes = 32 * 1024 * 1024
const MaxFiles = 512
const MaxExpandedBytes = 128 * 1024 * 1024
const MaxCompressionRatio = 100
const CompressionRatioMinBytes = 1024 * 1024
const DeflateMethod = '\x08\x00'
const ExcludedSourceDirectories = new Set(['.git', 'node_modules'])

function fail(message) {
  throw new Error(message)
}

function assertSafePath(path) {
  const normalized = path.replaceAll('\\', '/')
  const parts = normalized.split('/')
  const hasControlCharacter = [...normalized].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0
    return codePoint <= 0x1f || codePoint === 0x7f
  })
  if (
    normalized === '' ||
    normalized === '.' ||
    normalized.startsWith('/') ||
    /^[a-z]:\//iu.test(normalized) ||
    parts.includes('..') ||
    parts.length > 8 ||
    normalized.length > 240 ||
    hasControlCharacter
  )
    fail(`不安全的包内路径：${path}`)
  return normalized.normalize('NFC')
}

function addUniquePath(paths, path) {
  const folded = path.toLocaleLowerCase('en-US')
  if (paths.has(folded)) fail(`Mod 包含大小写或规范化后重复的路径：${path}`)
  paths.add(folded)
}

function parseManifest(bytes, origin, { bundled = false } = {}) {
  let raw
  try {
    raw = JSON.parse(bytes.toString('utf8'))
  } catch {
    fail(`${origin}/${VelarosModManifestFileName} 不是合法 JSON`)
  }
  const envelope = parseVelarosModEnvelope(raw, { origin })
  if (!envelope.ok) {
    fail(envelope.diagnostics.map((item) => `${item.path}: ${item.message}`).join('; '))
  }
  if (envelope.envelope.agent !== undefined)
    fail('此包包含旧 Agent seam；请将贡献注册为 Kernel 能力及 Context 来源后重新打包')
  return { raw, envelope: envelope.envelope }
}

async function readDirectoryEntries(root) {
  const entries = []
  let expandedBytes = 0
  const paths = new Set()
  const walk = async (directory) => {
    for (const dirent of await readdir(directory, { withFileTypes: true })) {
      if (dirent.isDirectory() && ExcludedSourceDirectories.has(dirent.name)) continue
      const absolute = resolve(directory, dirent.name)
      const info = await lstat(absolute)
      if (info.isSymbolicLink()) fail(`Mod 源码目录不能包含符号链接：${absolute}`)
      if (dirent.isDirectory()) await walk(absolute)
      else if (dirent.isFile()) {
        const path = assertSafePath(relative(root, absolute).split(sep).join('/'))
        addUniquePath(paths, path)
        if (entries.length >= MaxFiles) fail(`Mod 文件数超过 ${MaxFiles}`)
        if (expandedBytes + info.size > MaxExpandedBytes) fail('Mod 解压体积超过 128 MiB')
        const bytes = await readFile(absolute)
        expandedBytes += bytes.byteLength
        if (expandedBytes > MaxExpandedBytes) fail('Mod 解压体积超过 128 MiB')
        entries.push({ path, bytes })
      }
    }
  }
  await walk(root)
  return entries.sort(compareEntryPaths)
}

function compareEntryPaths(left, right) {
  if (left.path === right.path) return 0
  return left.path < right.path ? -1 : 1
}

function readZipDirectory(bytes) {
  if (bytes.byteLength > MaxArchiveBytes) fail('Mod 压缩包超过 32 MiB')
  // 复用 JSZip 的 ZIP 目录解析，保留同名、空文件和目录原始条目，先不解压或按名称合并。
  const directory = new ZipDirectory({ decodeFileName: zipUtf8.utf8decode })
  directory.load(bytes)
  return directory.files
}

function hasExcessiveCompression({ uncompressedSize, compressedSize }) {
  return (
    uncompressedSize > CompressionRatioMinBytes &&
    compressedSize > 0 &&
    uncompressedSize / compressedSize > MaxCompressionRatio
  )
}

function validateZipDirectory(files) {
  const paths = new Set()
  const records = []
  let expandedBytes = 0
  for (const file of files) {
    const { fileNameStr, decompressed } = file
    if (typeof file.unixPermissions === 'number' && (file.unixPermissions & 0o170000) === 0o120000)
      fail(`Mod 包不能包含符号链接：${fileNameStr}`)
    const path = file.dir ? fileNameStr : assertSafePath(fileNameStr)
    if (!file.dir) {
      addUniquePath(paths, path)
      if (paths.size > MaxFiles) fail(`Mod 文件数超过 ${MaxFiles}`)
    }
    if (
      !Number.isSafeInteger(decompressed.uncompressedSize) ||
      decompressed.uncompressedSize < 0
    )
      fail(`Mod 包文件长度无效：${path}`)
    expandedBytes += decompressed.uncompressedSize
    if (expandedBytes > MaxExpandedBytes) fail('Mod 解压体积超过 128 MiB')
    if (hasExcessiveCompression(decompressed)) fail(`Mod 包文件压缩比异常：${path}`)
    records.push({ path, file })
  }
  return records
}

function readZipEntry({ fileNameStr, decompressed }) {
  const { compressedContent, compression, uncompressedSize } = decompressed
  // JSZip 的目录解析已拒绝不支持的方法。DEFLATE 按声明容量解压，STORE 直接使用现有字节。
  const bytes =
    compression.magic === DeflateMethod
      ? inflateRawSync(compressedContent, { maxOutputLength: Math.max(1, uncompressedSize) })
      : compressedContent
  if (bytes.byteLength !== uncompressedSize)
    fail(`Mod 包文件长度与目录记录不一致：${fileNameStr}`)
  if (crc32(bytes) !== (decompressed.crc32 >>> 0)) fail(`Mod 包文件 CRC32 不匹配：${fileNameStr}`)
  return bytes
}

async function readArchiveEntries(archivePath) {
  if ((await stat(archivePath)).size > MaxArchiveBytes) fail('Mod 压缩包超过 32 MiB')
  const records = validateZipDirectory(readZipDirectory(await readFile(archivePath)))
  const entries = []
  for (const { path, file } of records) {
    const bytes = readZipEntry(file)
    if (!file.dir) entries.push({ path, bytes })
  }
  return entries.sort(compareEntryPaths)
}

async function createArchive(entries) {
  const options = {
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
    platform: 'UNIX',
  }
  const fileOptions = { date: DeterministicDate, createFolders: false }
  const zip = new JSZip()
  for (const { path, bytes } of entries) zip.file(path, bytes, fileOptions)
  const initial = await zip.generateAsync(options)
  const needsStore = readZipDirectory(initial).filter((file) =>
    hasExcessiveCompression(file.decompressed)
  )
  if (needsStore.length === 0) return initial
  const storedBytes = needsStore.reduce((sum, file) => sum + file.decompressed.uncompressedSize, 0)
  if (storedBytes > MaxArchiveBytes) fail('Mod 压缩包超过 32 MiB')

  // 按验证器的压缩比策略重存超限条目。载入不解压，其他条目复用已有的 DEFLATE 字节。
  const byPath = new Map(entries.map(({ path, bytes }) => [path, bytes]))
  const adjusted = await JSZip.loadAsync(initial)
  for (const { fileNameStr } of needsStore)
    adjusted.file(fileNameStr, byPath.get(fileNameStr), { ...fileOptions, compression: 'STORE' })
  const packed = await adjusted.generateAsync(options)
  validateZipDirectory(readZipDirectory(packed))
  return packed
}

function validateEntries(entries, origin, options) {
  const manifest = entries.find((entry) => entry.path === VelarosModManifestFileName)
  if (!manifest) fail(`包根目录缺少 ${VelarosModManifestFileName}`)
  return parseManifest(manifest.bytes, origin, options)
}

async function pack(sourceArg, outputArg, options) {
  if (!sourceArg) fail('用法：bun run mod pack <source-directory> [output.velarmod] [--bundled]')
  const source = resolve(sourceArg)
  const entries = await readDirectoryEntries(source)
  const parsed = validateEntries(entries, source, options)
  const output = resolve(
    outputArg ?? `${parsed.envelope.module.id}-${parsed.envelope.module.version}${ArchiveExtension}`
  )
  if (extname(output).toLowerCase() !== ArchiveExtension)
    fail(`输出文件必须以 ${ArchiveExtension} 结尾`)

  const bytes = await createArchive(entries)
  await mkdir(dirname(output), { recursive: true })
  await writeFile(output, bytes)
  console.log(`${parsed.envelope.module.id}@${parsed.envelope.module.version} -> ${output}`)
}

async function inspect(inputArg, options) {
  if (!inputArg) fail('用法：bun run mod inspect <package.velarmod>')
  const input = resolve(inputArg)
  const entries = await readArchiveEntries(input)
  const parsed = validateEntries(entries, input, options)
  const agent = parsed.envelope.agent ?? {}
  console.log(
    JSON.stringify(
      {
        file: basename(input),
        id: parsed.envelope.module.id,
        version: parsed.envelope.module.version,
        publisher: agent.publisher ?? '',
        trustClaim: agent.trust ?? '',
        permissions: parsed.envelope.module.permissions,
        fileCount: entries.length,
        expandedBytes: entries.reduce((sum, entry) => sum + entry.bytes.byteLength, 0),
      },
      null,
      2
    )
  )
}

async function validate(inputArg, options) {
  if (!inputArg) fail('用法：bun run mod validate <source-directory|package.velarmod>')
  const input = resolve(inputArg)
  const info = await lstat(input)
  const entries = info.isDirectory()
    ? await readDirectoryEntries(input)
    : await readArchiveEntries(input)
  const parsed = validateEntries(entries, input, options)
  console.log(`valid ${parsed.envelope.module.id}@${parsed.envelope.module.version}`)
}

const [command, ...rawArgs] = process.argv.slice(2)
const bundled = rawArgs.includes('--bundled')
const args = rawArgs.filter((arg) => arg !== '--bundled')

if (command === 'pack') await pack(args[0], args[1], { bundled })
else if (command === 'inspect') await inspect(args[0], { bundled })
else if (command === 'validate') await validate(args[0], { bundled })
else fail('用法：bun run mod <pack|validate|inspect> ...')
