/**
 * 演练沙箱：镜像一棵目录树、记印记、算差量、落回源目录、剪断镜像仓库的推送，以及只许删沙箱基目录之下东西的守卫与路径在不在根里的判定。
 */

import { createHash, randomBytes } from 'node:crypto'
import type { BigIntStats, Stats } from 'node:fs'
import { constants, createReadStream } from 'node:fs'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { dirname, join, posix, resolve } from 'node:path'

import { createTwoFilesPatch } from 'diff'

import {
  fileMetadataToken,
  isArray,
  isEmpty,
  isFalse,
  isNull,
  isPlainObject,
  isPresent,
  isString,
  isUndefined,
  readErrnoCode,
} from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import type { PlatformCompatibilityApi } from '@velaros-ai/core/platform'
import { createPlatform, currentPlatform } from '@velaros-ai/core/platform'
import { textCodec, textFileIo } from '@velaros-ai/core/text-files'
import { resolveRealPath } from '@velaros-ai/core/utils/RealPath'

import { RehearsalSandboxLimits, SandboxErrorCodes } from '../contract/constants.js'
import type {
  SandboxConflict,
  SandboxFileStamp,
  SandboxManifest,
  SandboxScanCache,
  SandboxStampTable,
} from '../types/mirror.js'
import type {
  SandboxApplyResult,
  SandboxDiff,
  SandboxIgnoredMode,
  SandboxRecord,
  SandboxTextDiff,
} from '../types/rehearsal-sandbox.js'

import { SandboxTuning } from './tuning.js'

/** 判断一个路径是否在某个根目录之内（含根目录本身）：交给 platform 的路径文本判定，Windows 与 macOS 上不区分大小写；根是 `/`、`C:\\` 这种也对。 */
export function isPathInsideRoot(
  candidatePath: string,
  rootPath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const rules: PlatformCompatibilityApi =
    platform === currentPlatform.getPlatform() ? currentPlatform : createPlatform({ platform })
  const paths = platform === 'win32' ? path.win32 : path.posix
  return rules.isPathTextInside(paths.resolve(candidatePath), rootPath)
}

/** 沙箱都放在临时区的这个基目录之下；删除前核对路径确实在它之下。 */
export function sandboxBaseDirectory(tempDir: string = tmpdir()): string {
  return join(tempDir, 'velaros-sandbox')
}

/** 生成沙箱 id，同时也是目录名：日期时间加随机段，只含数字、小写字母和横线。 */
export function newSandboxId(now: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `${stamp}-${randomBytes(3).toString('hex')}`
}

/** 沙箱 id 的形状；不合形状的 id 连目录名都拼不出来，防止路径穿越。 */
export function isSandboxId(value: string): boolean {
  return /^\d{8}-\d{6}-[a-f0-9]{6}$/.test(value)
}

/** 核对一个路径确实在沙箱基目录之下（两边都解开符号链接再比；基目录本身不算），不在就抛 PERMISSION——递归删除只许删这里面的东西。 */
export async function assertInsideSandboxBase(path: string, base: string): Promise<string> {
  const real = await resolveRealPath(path)
  const realBase = await resolveRealPath(base)
  // 真实路径已经解开，按字面比（realpath 给出的就是盘上的写法）；基目录本身不算「在它之下」。
  const inside = currentPlatform.relativePathTextInside(real, realBase, { caseSensitive: true })
  if (isNull(inside) || inside === '.') {
    throw new AppError('PERMISSION', `拒绝操作 ${path}：它不在沙箱基目录 ${base} 之下`)
  }
  return real
}

/**
 * 按 id 取沙箱目录并核对：id 合形状（VALIDATION）；这一项本身不是符号链接、解开链接后正好是基目录下面一层，
 * 不是基目录本身也不在更深处（PERMISSION）。返回解开链接后的真实路径；递归删除和按清单重新登记都先过它。
 */
export async function sandboxDirectoryOf(base: string, sandboxId: string): Promise<string> {
  if (!isSandboxId(sandboxId)) throw new AppError('VALIDATION', `不是沙箱 id：${sandboxId}`)
  const directory = join(base, sandboxId)
  const stats = await lstat(directory).catch((error: unknown) => {
    if (readErrnoCode(error) === 'ENOENT') return null
    throw error
  })
  if (stats?.isSymbolicLink())
    throw new AppError('PERMISSION', `拒绝操作 ${directory}：它是符号链接，不是沙箱目录`)
  const real = await assertInsideSandboxBase(directory, base)
  if (dirname(real) !== (await resolveRealPath(base)))
    throw new AppError('PERMISSION', `拒绝操作 ${directory}：它不是沙箱基目录下面一层的目录`)
  return real
}

/** 读当前格式清单并核固定镜像根；已有 owner 时还须核 id/source/root，不能把盘上改写当成新的授权身份。缺席或坏格式报 NOT_FOUND，权限与 IO 错误保留。 */
export async function readSandboxManifest(
  directory: string,
  expected?: SandboxRecord
): Promise<SandboxManifest> {
  const raw = await readFile(join(directory, 'manifest.json'), 'utf8').catch((error: unknown) => {
    if (readErrnoCode(error) === 'ENOENT') return null
    throw error
  })
  if (isNull(raw))
    throw new AppError('NOT_FOUND', `${directory} 下没有沙箱清单：这个沙箱已经丢弃，或者从来没建过`)
  let parsed: unknown = null
  try {
    parsed = JSON.parse(raw)
  } catch {
    // arch-guard:silent-catch-ok 写了一半的清单按读不出来处理，下面统一报 NOT_FOUND。
  }
  if (
    !isPlainObject(parsed) ||
    parsed.version !== 2 ||
    !isPlainObject(parsed.record) ||
    parsed.record.id !== path.basename(directory) ||
    !isString(parsed.record.source) ||
    !path.isAbsolute(parsed.record.source) ||
    !isString(parsed.record.root) ||
    !path.isAbsolute(parsed.record.root) ||
    !Number.isFinite(parsed.record.createdAt) ||
    typeof parsed.record.network !== 'boolean' ||
    typeof parsed.record.git !== 'boolean' ||
    !isString(parsed.record.ignored) ||
    !['link', 'copy', 'skip'].includes(parsed.record.ignored) ||
    !Number.isSafeInteger(parsed.record.fileCount) ||
    Number(parsed.record.fileCount) < 0 ||
    !Number.isSafeInteger(parsed.record.bytes) ||
    Number(parsed.record.bytes) < 0 ||
    !isArray(parsed.record.linkedDirectories) ||
    !parsed.record.linkedDirectories.every(manifestPath) ||
    (parsed.record.detachedGitLinks !== undefined &&
      (!isArray(parsed.record.detachedGitLinks) ||
        !parsed.record.detachedGitLinks.every(manifestPath))) ||
    !stampTable(parsed.files) ||
    !stampTable(parsed.mirror)
  )
    throw new AppError('NOT_FOUND', `${directory} 下的沙箱清单读不出来`)
  const manifest = parsed as unknown as SandboxManifest
  if (manifest.record.root !== join(directory, 'tree'))
    throw new AppError('PERMISSION', '沙箱清单的镜像根不属于当前受控目录。')
  if (
    expected &&
    (manifest.record.id !== expected.id ||
      manifest.record.source !== expected.source ||
      manifest.record.root !== expected.root)
  )
    throw new AppError('PERMISSION', '沙箱清单的源目录或镜像身份与当前句柄不一致，拒绝读写。')
  return {
    ...manifest,
    record: { ...manifest.record, root: join(directory, 'tree') },
    files: Object.assign(Object.create(null), manifest.files),
    mirror: Object.assign(Object.create(null), manifest.mirror),
  }
}

/** 清单只接受当前生产者的根内 posix 相对路径，不能借旧路径字段越界读取。 */
function manifestPath(value: unknown): value is string {
  return (
    isString(value) &&
    value.length > 0 &&
    !value.includes('\\') &&
    !path.isAbsolute(value) &&
    !path.posix.isAbsolute(value) &&
    value.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  )
}

/** 普通文件必须带完整内容版本；链接仅保存链接文字，拒绝旧的仅元数据清单。 */
function stampTable(value: unknown): boolean {
  if (!isPlainObject(value)) return false
  return Object.entries(value).every(([entryPath, stamp]) => {
    if (
      !manifestPath(entryPath) ||
      !isPlainObject(stamp) ||
      !Number.isSafeInteger(stamp.size) ||
      Number(stamp.size) < 0 ||
      !Number.isFinite(stamp.mtimeMs) ||
      !Number.isInteger(stamp.mode) ||
      Number(stamp.mode) < 0 ||
      Number(stamp.mode) > 0o777
    )
      return false
    if (isString(stamp.link)) return stamp.contentVersion === undefined
    if (stamp.link !== undefined || !isString(stamp.contentVersion)) return false
    const match = /^\["file",\d+,"([a-f0-9]{64})"\]$/u.exec(stamp.contentVersion)
    return !!match && stamp.contentVersion === JSON.stringify(['file', stamp.mode, match[1]])
  })
}

/** 从 lstat 结果取一个条目的印记；符号链接记它指向哪。 */
export function stampOfEntry(stats: Stats | BigIntStats, link?: string): SandboxFileStamp {
  // 纳秒值按整秒拆开计算，与普通 Stats 的毫秒精度一致。
  const mtimeMs =
    'mtimeNs' in stats
      ? Number(stats.mtimeNs / 1_000_000_000n) * 1_000 +
        Number(stats.mtimeNs % 1_000_000_000n) / 1_000_000
      : stats.mtimeMs
  const stamp: SandboxFileStamp = {
    size: Number(stats.size),
    mtimeMs,
    mode: Number(stats.mode) & 0o777,
  }
  if (isPresent(link)) stamp.link = link
  return stamp
}

/** 普通文件补充流式内容版本，避免时间戳精度碰撞漏掉等长改写。 */
export async function contentStamp(
  path: string,
  stats: Stats | BigIntStats,
  link?: string,
  signal?: AbortSignal
): Promise<SandboxFileStamp> {
  signal?.throwIfAborted()
  const stamp = stampOfEntry(stats, link)
  if (stats.isFile()) {
    const version = await sandboxEntryVersion(path, signal)
    if (isNull(version)) throw new AppError('NOT_FOUND', `镜像期间文件已消失：${path}`)
    if (!version.startsWith(`["file",${stamp.mode},`))
      throw new AppError('CONFLICT', `镜像期间文件类型或权限改变：${path}`)
    stamp.contentVersion = version
  }
  return stamp
}

/** 预览复用上次的内容版本；首次读取或元数据改变后，只缓存读取前后稳定的文件。 */
export async function scanMirrorFile(
  root: string,
  relativePath: string,
  cache: SandboxScanCache,
  signal?: AbortSignal
): Promise<SandboxFileStamp> {
  const path = join(root, relativePath)
  const stats = await lstat(path, { bigint: true })
  const token =
    stats.isFile() && stats.ino !== 0n && stats.ctimeNs !== 0n
      ? fileMetadataToken(stats)
      : undefined
  const cached = cache.get(relativePath)
  if (token && cached?.token === token)
    return { ...stampOfEntry(stats), contentVersion: cached.contentVersion }
  cache.delete(relativePath)
  const stamp = await contentStamp(path, stats, undefined, signal)
  if (token && stamp.contentVersion) {
    const after = await lstat(path, { bigint: true }).catch((error: unknown) => {
      if (readErrnoCode(error) === 'ENOENT') return null
      throw error
    })
    if (after?.isFile() && fileMetadataToken(after) === token)
      cache.set(relativePath, { token, contentVersion: stamp.contentVersion })
  }
  return stamp
}

/** 两个当前格式印记是否相同；普通文件的内容版本不可缺省。 */
export function sameStamp(a: SandboxFileStamp, b: SandboxFileStamp): boolean {
  return (
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.mode === b.mode &&
    a.link === b.link &&
    (isString(a.link) ||
      (isString(a.contentVersion) &&
        isString(b.contentVersion) &&
        a.contentVersion === b.contentVersion))
  )
}

/** 一个相对路径是不是某个仓库的配置文件：任意一层 `.git` 目录里（含子模块的 `.git/modules/…`）名叫 config 或 config.worktree 的文件。 */
function isGitConfigPath(relativePath: string): boolean {
  const segments = relativePath.split('/')
  return (
    segments.slice(0, -1).includes('.git') &&
    ['config', 'config.worktree'].includes(segments.at(-1) ?? '')
  )
}

/** 一个 `.git` 链接文件（内容是 `gitdir: <路径>`，git worktree 与子模块用它）指向的仓库目录是否落在 root 之外；不是链接文件返回 false。 */
async function gitLinkPointsOutside(linkFile: string, root: string): Promise<boolean> {
  const head = await textFileIo
    .readHead(linkFile, SandboxTuning.gitLinkBytes)
    .catch((error: unknown) => {
      if (readErrnoCode(error) === 'ENOENT') return null
      throw error
    })
  const target = head
    ? /^gitdir:[ \t]*(.+?)[ \t]*\r?$/mu.exec(head.toString('utf8'))?.[1]
    : undefined
  if (!target) return false
  return !isPathInsideRoot(await resolveRealPath(resolve(dirname(linkFile), target)), root)
}

/**
 * 递归镜像源目录到镜像根：文件按写时复制（不支持的文件系统退回普通复制），忽略的目录按 ignored 处理（copy 时连里面的东西整个复制过来），
 * 忽略目录之外被忽略的文件不复制。源目录里主人不可写的目录先按可写建出来、拷完再改回原来的权限位。
 * 返回两张印记表：files 是源目录里每个文件与符号链接的印记，mirror 是镜像里每个条目（含链接过去的忽略目录）的印记；
 * 另外给出镜像里每个仓库的配置文件（剪推送用），以及没放进镜像的 `.git` 链接文件——它们指向源目录外的真实仓库，放进来镜像里的 git 就会直接读写那个仓库。
 */
export async function mirrorTree(
  source: string,
  root: string,
  options: {
    ignored: SandboxIgnoredMode
    shouldSkip: (absolutePath: string, isDirectory: boolean) => Promise<boolean>
    limits: { files: number; bytes: number }
    scanCache?: SandboxScanCache
    signal?: AbortSignal
  }
): Promise<{
  files: SandboxStampTable
  mirror: SandboxStampTable
  bytes: number
  linkedDirectories: string[]
  gitConfigs: string[]
  detachedGitLinks: string[]
}> {
  const files: SandboxStampTable = Object.create(null)
  const mirror: SandboxStampTable = Object.create(null)
  const linkedDirectories: string[] = []
  const gitConfigs: string[] = []
  const detachedGitLinks: string[] = []
  let bytes = 0
  let count = 0
  const signal = options.signal
  const countEntry = (size: number): void => {
    count += 1
    bytes += size
    if (count > options.limits.files)
      throw new AppError(
        'VALIDATION',
        `源目录的文件超过 ${options.limits.files} 个；换一个小一点的目录或忽略构建产物`
      )
    if (bytes > options.limits.bytes)
      throw new AppError(
        'VALIDATION',
        `源目录超过 ${options.limits.bytes} 字节；换一个小一点的目录或忽略构建产物`
      )
  }
  // 待遍历的目录；insideCopiedIgnored 为真表示它在 ignored=copy 整个复制过来的忽略目录里，里面的东西不再按 gitignore 跳过。
  const pending: Array<{ relative: string; insideCopiedIgnored: boolean }> = [
    { relative: '', insideCopiedIgnored: false },
  ]
  // 源目录里主人不可写的目录：先建成可写的好往里拷，全部拷完再改回原来的权限位。
  const lockedDirectories: Array<{ path: string; mode: number }> = []
  while (!isEmpty(pending)) {
    signal?.throwIfAborted()
    const { relative, insideCopiedIgnored } = pending.pop()!
    const entries = await readdir(join(source, relative), { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))
    for (const entry of entries) {
      signal?.throwIfAborted()
      const relativePath = relative ? posix.join(relative, entry.name) : entry.name
      const sourcePath = join(source, relativePath)
      const mirrorPath = join(root, relativePath)
      const stats = await lstat(sourcePath)
      const ignored =
        !insideCopiedIgnored && (await options.shouldSkip(sourcePath, entry.isDirectory()))
      if (entry.isSymbolicLink()) {
        if (ignored) continue
        countEntry(0)
        const target = await readlink(sourcePath)
        await symlink(target, mirrorPath)
        files[relativePath] = stampOfEntry(stats, target)
        mirror[relativePath] = stampOfEntry(await lstat(mirrorPath), target)
        continue
      }
      if (entry.isDirectory()) {
        if (ignored) {
          if (options.ignored === 'skip') continue
          if (options.ignored === 'link') {
            countEntry(0)
            await symlink(sourcePath, mirrorPath, process.platform === 'win32' ? 'junction' : 'dir')
            mirror[relativePath] = stampOfEntry(await lstat(mirrorPath), sourcePath)
            linkedDirectories.push(relativePath)
            continue
          }
        }
        const mode = stats.mode & 0o777
        await mkdir(mirrorPath, { mode: mode | 0o700 })
        if ((mode & 0o700) !== 0o700) lockedDirectories.push({ path: mirrorPath, mode })
        pending.push({
          relative: relativePath,
          insideCopiedIgnored: insideCopiedIgnored || ignored,
        })
        continue
      }
      if (!entry.isFile() || ignored) continue
      if (entry.name === '.git' && (await gitLinkPointsOutside(sourcePath, source))) {
        detachedGitLinks.push(relativePath)
        continue
      }
      countEntry(stats.size)
      signal?.throwIfAborted()
      await copyFile(sourcePath, mirrorPath, constants.COPYFILE_FICLONE)
      await chmod(mirrorPath, stats.mode & 0o777)
      files[relativePath] = await contentStamp(sourcePath, stats, undefined, signal)
      mirror[relativePath] = options.scanCache
        ? await scanMirrorFile(root, relativePath, options.scanCache, signal)
        : await contentStamp(mirrorPath, await lstat(mirrorPath), undefined, signal)
      if (isGitConfigPath(relativePath)) gitConfigs.push(relativePath)
    }
  }
  for (const { path, mode } of lockedDirectories.reverse()) {
    signal?.throwIfAborted()
    await chmod(path, mode)
  }
  signal?.throwIfAborted()
  return { files, mirror, bytes, linkedDirectories, gitConfigs, detachedGitLinks }
}

/**
 * 递归删除一个已经核对过的沙箱目录：先直接删；碰到主人不可写的目录（go 模块缓存、镜像里 chmod -R a-w 过的）删不掉时，
 * 把整棵树里的目录都改成主人可读写可进（不跟随符号链接）再删一次。
 */
export async function removeSandboxDirectory(directory: string): Promise<void> {
  try {
    await rm(directory, { recursive: true, force: true })
    return
  } catch (error) {
    const code = readErrnoCode(error)
    if (code !== 'EACCES' && code !== 'EPERM') throw error
  }
  const pending = [directory]
  while (!isEmpty(pending)) {
    const current = pending.pop()!
    await chmod(current, 0o700).catch(() => null)
    const entries = await readdir(current, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) if (entry.isDirectory()) pending.push(join(current, entry.name))
  }
  await rm(directory, { recursive: true, force: true })
}

/** 遍历一棵树得到每个文件与符号链接的印记，不跟随符号链接（链接过去的忽略目录因此不会被翻）。 */
export async function scanTree(
  root: string,
  signal?: AbortSignal,
  cache?: SandboxScanCache
): Promise<SandboxStampTable> {
  const files: SandboxStampTable = Object.create(null)
  const pending: string[] = ['']
  while (!isEmpty(pending)) {
    signal?.throwIfAborted()
    const relative = pending.pop()!
    const entries = await readdir(join(root, relative), { withFileTypes: true })
    for (const entry of entries) {
      signal?.throwIfAborted()
      const relativePath = relative ? posix.join(relative, entry.name) : entry.name
      const absolutePath = join(root, relativePath)
      if (entry.isSymbolicLink()) {
        files[relativePath] = stampOfEntry(await lstat(absolutePath), await readlink(absolutePath))
      } else if (entry.isDirectory()) {
        pending.push(relativePath)
      } else if (entry.isFile()) {
        files[relativePath] = cache
          ? await scanMirrorFile(root, relativePath, cache, signal)
          : await contentStamp(absolutePath, await lstat(absolutePath), undefined, signal)
      }
    }
  }
  if (cache) {
    for (const path of cache.keys()) {
      if (!files[path]?.contentVersion) cache.delete(path)
    }
  }
  return files
}

/** 一个相对路径是不是某个仓库 .git 里面的东西（任意一层，嵌套仓库、子模块的也算）。 */
export function isGitInternalPath(relativePath: string): boolean {
  return /(?:^|\/)\.git(?:\/|$)/u.test(relativePath)
}

/** git 配置里一个 remote 段的开头：`[remote "名字"]`，节名大小写、括号内外的空白随意，也认旧式的 `[remote.名字]`。 */
const RemoteSectionHeader = /^\s*\[\s*remote(?:\s+"(?:[^"\\]|\\.)*"|\.[^\]\s]+)\s*\]/iu

/**
 * 把镜像里每个仓库的推送地址改成无效值：给出的每个配置文件里，每个 remote 段开头下面紧跟着加一行 `pushurl = DISABLED-BY-VELAROS-SANDBOX`
 * （沿用那一行的换行符，CRLF 也认），git 按 pushurl 的顺序推、第一个就失败，fetch 照常。返回真正改过的文件。
 */
export async function disableGitPush(
  root: string,
  configPaths: readonly string[],
  signal?: AbortSignal
): Promise<string[]> {
  const changed: string[] = []
  for (const relativePath of configPaths) {
    signal?.throwIfAborted()
    const path = join(root, relativePath)
    const config = await readFile(path, { encoding: 'utf8', signal }).catch((error: unknown) => {
      if (readErrnoCode(error) === 'ENOENT') return null
      throw error
    })
    if (isNull(config)) continue
    const rewritten = config
      .split(/(?<=\n)/u)
      .map((line) => {
        if (!RemoteSectionHeader.test(line)) return line
        const eol = line.endsWith('\r\n') ? '\r\n' : '\n'
        return `${line.endsWith('\n') ? line : `${line}${eol}`}\tpushurl = DISABLED-BY-VELAROS-SANDBOX${eol}`
      })
      .join('')
    if (rewritten === config) continue
    signal?.throwIfAborted()
    await writeFile(path, rewritten, { signal })
    changed.push(relativePath)
  }
  return changed
}

/** 读一个文件当文本（按认出的编码严格解码，不超过上限）；二进制、认不出编码或太长就返回 null。 */
async function readTextForDiff(
  path: string,
  maxChars: number,
  signal?: AbortSignal
): Promise<Nullable<string>> {
  signal?.throwIfAborted()
  const stats = await lstatIfPresent(path)
  if (!stats?.isFile() || stats.size > maxChars * 4) return null
  const text = textCodec.decode(await readFile(path, { signal }))?.content
  return isUndefined(text) || text.length > maxChars ? null : text
}

/** 只有 ENOENT 是缺席；权限与 IO 故障不得被解释成文件消失或空结果。 */
async function lstatIfPresent(path: string): Promise<Nullable<Stats>> {
  try {
    return await lstat(path)
  } catch (error) {
    if (readErrnoCode(error) === 'ENOENT') return null
    throw error
  }
}

/** 渲染一个文本文件的统一差量并按字符预算截断。 */
export function renderTextDiff(
  path: string,
  oldText: string,
  newText: string,
  maxChars: number
): SandboxTextDiff {
  const diff = createTwoFilesPatch(path, path, oldText, newText, '', '', { context: 3 })
  return diff.length > maxChars
    ? { path, diff: diff.slice(0, maxChars), truncated: true }
    : { path, diff, truncated: false }
}

/**
 * 比较镜像现在的印记和创建时的清单，算出新增、修改、删除三列（.git 里的东西只汇总成 gitChanged）。
 * 大小和权限位相同、只是修改时间变了的文件，再和源目录里没变过的那份比内容，内容一样就不算修改。
 * 三列永远完整，指纹按它们和镜像印记算，落回时拿它核对镜像在看过差量之后有没有再变。
 * 新增与修改的文本文件附统一差量（paths 只给这些文件附，textDiffs 为 false 时一个都不附）；只守内存的上限：
 * 比单文件上限还大的、装不下总上限的、二进制的、源目录那份也变了没有基线的不附，note 里分别说。
 */
export async function diffMirror(
  manifest: SandboxManifest,
  current: SandboxStampTable,
  options: { paths?: readonly string[]; textDiffs?: boolean; signal?: AbortSignal }
): Promise<Omit<SandboxDiff, 'sandboxId' | 'source'>> {
  const { root, source } = manifest.record
  const signal = options.signal
  signal?.throwIfAborted()
  const created: string[] = []
  const modified: string[] = []
  const deleted: string[] = []
  let gitChanged = false
  const noteGit = (path: string): boolean => {
    if (!isGitInternalPath(path)) return false
    gitChanged = true
    return true
  }
  for (const path of Object.keys(current).sort()) {
    signal?.throwIfAborted()
    const before = manifest.mirror[path]
    if (!before) {
      if (!noteGit(path)) created.push(path)
      continue
    }
    const after = current[path]!
    if (sameStamp(before, after)) continue
    const sourceBefore = manifest.files[path]
    if (
      before.size === after.size &&
      before.mode === after.mode &&
      !isPresent(before.link) &&
      isPresent(after.contentVersion) &&
      after.contentVersion === sourceBefore?.contentVersion
    ) {
      // 内容版本已在扫描时算出；只有和创建时的源版本相同，才需要检查源文件是否仍是基线。
      const sourceStats = await lstatIfPresent(join(source, path))
      if (
        sourceStats?.isFile() &&
        sourceBefore &&
        sameStamp(
          await contentStamp(join(source, path), sourceStats, undefined, signal),
          sourceBefore
        )
      )
        continue
    }
    if (!noteGit(path)) modified.push(path)
  }
  for (const path of Object.keys(manifest.mirror).sort()) {
    signal?.throwIfAborted()
    if (path in current) continue
    if (!noteGit(path)) deleted.push(path)
  }
  // 直接使用本次扫描的版本；落回准备和暂存完成后会分别重新扫描核对指纹。
  const versions = [...created, ...modified].map((path) => {
    const { link, contentVersion } = current[path]!
    return [path, isPresent(link) ? JSON.stringify(['link', link]) : (contentVersion ?? null)]
  })
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        created: created.map((path) => [path, current[path]]),
        modified: modified.map((path) => [path, current[path]]),
        deleted,
        versions,
      })
    )
    .digest('hex')
    .slice(0, 16)
  const textDiffs: SandboxTextDiff[] = []
  let omittedDiffs = 0
  let overBudget = 0
  let budget = RehearsalSandboxLimits.diffTotalChars
  const wanted = isUndefined(options.paths) ? null : new Set(options.paths)
  const candidates = isFalse(options.textDiffs)
    ? []
    : [...modified, ...created].filter((path) => isNull(wanted) || wanted.has(path))
  for (const path of candidates) {
    signal?.throwIfAborted()
    if (budget <= 0) {
      omittedDiffs += 1
      overBudget += 1
      continue
    }
    const after = await readTextForDiff(
      join(root, path),
      RehearsalSandboxLimits.diffFileChars,
      signal
    )
    if (isNull(after)) {
      omittedDiffs += 1
      continue
    }
    let before = ''
    if (path in manifest.mirror) {
      // 修改前的内容只能从源目录里没动过的那份拿；源目录也变了就没有基线。
      const sourceStats = await lstatIfPresent(join(source, path))
      const sourceBefore = manifest.files[path]
      if (
        !sourceStats?.isFile() ||
        !sourceBefore ||
        !sameStamp(
          await contentStamp(join(source, path), sourceStats, undefined, signal),
          sourceBefore
        )
      ) {
        omittedDiffs += 1
        continue
      }
      const baseline = await readTextForDiff(
        join(source, path),
        RehearsalSandboxLimits.diffFileChars,
        signal
      )
      if (isNull(baseline)) {
        omittedDiffs += 1
        continue
      }
      before = baseline
    }
    const rendered = renderTextDiff(
      path,
      before,
      after,
      Math.min(RehearsalSandboxLimits.diffFileChars, budget)
    )
    budget -= rendered.diff.length
    textDiffs.push(rendered)
  }
  const result: Omit<SandboxDiff, 'sandboxId' | 'source'> = {
    created,
    modified,
    deleted,
    gitChanged,
    textDiffs,
    omittedDiffs,
    fingerprint,
  }
  if (omittedDiffs > 0) {
    const budgetNote =
      overBudget > 0 ? `其中 ${overBudget} 个是这次差量装不下了，用 paths 分几次看；` : ''
    result.note = `${omittedDiffs} 个文件没附差量（二进制、比单文件上限还大，或源目录里那份也变了没有基线）；${budgetNote}要看内容就在镜像里 run 一条 cat。`
  }
  signal?.throwIfAborted()
  return result
}

/** 落回时整批不落的错误：什么都没写，码是 SANDBOX_CONFLICT，message 列出每处冲突；完整清单在 context.conflicts。 */
export function sandboxApplyConflict(conflicts: readonly SandboxConflict[]): AppError {
  const listed = conflicts
    .slice(0, SandboxTuning.listedPaths)
    .map((conflict) => `${conflict.path}：${conflict.message}`)
    .join('；')
  return new AppError(
    SandboxErrorCodes.conflict,
    `源目录里有 ${conflicts.length} 个文件自建沙箱以来变过，什么都没写。${listed}。从现在的源目录重建沙箱，或者只落回没有冲突的路径`,
    undefined,
    { executionOutcome: 'not-applied', conflicts: [...conflicts] }
  )
}

/** 落回时镜像跟落回前核对的那份差量不一样了：什么都没写，码是 SANDBOX_CHANGED。 */
export function sandboxChangedSinceDiff(): AppError {
  return new AppError(
    SandboxErrorCodes.changed,
    '看过差量之后沙箱里的改动又变了（镜像里可能还有命令在跑），什么都没写；等镜像里的命令跑完，重新 diff 再 apply',
    undefined,
    { executionOutcome: 'not-applied' }
  )
}

/** 核对一处变化落回时源目录的状态：改过、丢了、凭空出现都算冲突；没冲突返回 null。 */
async function conflictOf(
  source: string,
  manifest: SandboxManifest,
  path: string,
  kind: 'created' | 'modified' | 'deleted',
  signal?: AbortSignal
): Promise<Nullable<SandboxConflict>> {
  signal?.throwIfAborted()
  const stats = await lstatIfPresent(join(source, path))
  if (kind === 'created')
    return stats
      ? { path, reason: 'appeared', message: '源目录里这个路径现在有文件，建沙箱时没有' }
      : null
  const before = manifest.files[path]
  if (!stats) return { path, reason: 'missing', message: '源文件在建沙箱之后被删了' }
  const link = stats.isSymbolicLink() ? await readlink(join(source, path)) : undefined
  if (!before || !sameStamp(await contentStamp(join(source, path), stats, link, signal), before))
    return { path, reason: 'changed', message: '源文件在建沙箱之后被改过；看过再决定要不要落回' }
  return null
}

/** 源目录里一条相对路径的各级上级中，第一个已经存在却不是真目录的（符号链接或文件）；都是目录或还不存在时返回 null。 */
async function blockingAncestor(
  source: string,
  path: string,
  signal?: AbortSignal
): Promise<Nullable<{ path: string; link: boolean }>> {
  const segments = path.split('/')
  for (let depth = 1; depth < segments.length; depth += 1) {
    signal?.throwIfAborted()
    const ancestor = segments.slice(0, depth).join('/')
    const stats = await lstatIfPresent(join(source, ancestor))
    if (!stats) return null
    if (stats.isSymbolicLink()) return { path: ancestor, link: true }
    if (!stats.isDirectory()) return { path: ancestor, link: false }
  }
  return null
}

/** 条目内容与权限的快照；流式散列普通文件，链接只记录链接文字，不跟随到镜像或源根之外。 */
async function sandboxEntryVersion(path: string, signal?: AbortSignal): Promise<Nullable<string>> {
  signal?.throwIfAborted()
  let stats: Stats
  try {
    stats = await lstat(path)
  } catch (error) {
    if (readErrnoCode(error) === 'ENOENT') return null
    throw error
  }
  if (stats.isSymbolicLink()) return JSON.stringify(['link', await readlink(path)])
  if (!stats.isFile()) return JSON.stringify(['other', stats.mode])
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal })) {
    signal?.throwIfAborted()
    digest.update(chunk)
  }
  signal?.throwIfAborted()
  return JSON.stringify(['file', stats.mode & 0o777, digest.digest('hex')])
}

/** 把镜像里的一个文件或符号链接复制到暂存路径：文件按写时复制并保留权限位，符号链接照原样再建一个。 */
async function stageEntry(from: string, to: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const stats = await lstat(from)
  if (stats.isSymbolicLink()) {
    await symlink(await readlink(from), to)
    return
  }
  await copyFile(from, to, constants.COPYFILE_FICLONE)
  signal?.throwIfAborted()
  await chmod(to, stats.mode & 0o777)
}

/** 把暂存好的条目原子地挪到目标位置（缺的上级目录补建）；隔着挂载点挪不动时，就在目标旁边复制一份再原子替换。 */
async function moveIntoPlace(
  staged: string,
  target: string,
  verify: () => Promise<void>
): Promise<void> {
  await mkdir(dirname(target), { recursive: true })
  try {
    await verify()
    await rename(staged, target)
  } catch (error) {
    if (readErrnoCode(error) !== 'EXDEV') throw error
    const nearby = `${target}.velaros-sandbox-${process.pid}.tmp`
    await stageEntry(staged, nearby)
    try {
      await verify()
      await rename(nearby, target)
    } finally {
      await rm(nearby, { force: true })
    }
  }
}

/** 删除之后，源目录里变空、镜像里也已经没有的上级目录自底向上一并删掉；镜像里还在的、不空的目录照留。 */
async function removeEmptiedDirectories(
  root: string,
  source: string,
  deleted: readonly string[]
): Promise<void> {
  const directories = new Set<string>()
  for (const path of deleted) {
    for (
      let directory = posix.dirname(path);
      directory !== '.' && !directories.has(directory);
      directory = posix.dirname(directory)
    )
      directories.add(directory)
  }
  for (const directory of [...directories].sort(
    (a, b) => b.split('/').length - a.split('/').length
  )) {
    if (await lstatIfPresent(join(root, directory))) continue
    await rmdir(join(source, directory)).catch(() => null)
  }
}

/** 落回途中出错时的报错：一条都还没落回就标 not-applied；落回了一部分就在 message 与 context.applied 里点名已经落回的路径。 */
export function sandboxApplyFailure(error: unknown, applied: readonly string[]): AppError {
  const failure = AppError.from(error)
  if (isEmpty(applied))
    return new AppError(failure.code, `落回时出错，源目录里什么都没改：${failure.message}`, error, {
      ...failure.context,
      executionOutcome: 'not-applied',
    })
  const listed = applied.slice(0, SandboxTuning.listedPaths).join('、')
  return new AppError(
    failure.code,
    `已经落回了 ${applied.length} 个路径（${listed}），操作未完成：${failure.message}`,
    error,
    { executionOutcome: 'failed', applied: [...applied] }
  )
}

/**
 * 把镜像里选中的变化落回源目录，只写在源目录之内，要么全落、要么如实报出落了哪些：
 * 先把每一处核对一遍——源目录里改过、丢了、凭空出现，或者上级路径是符号链接、是文件（又不在这次删除之列），都算冲突，整批不落；
 * 再把新增与覆盖的内容拷进源目录里的暂存目录，拷不全就什么都不落；最后挪到位（镜像把文件换成了同名目录的，先删那个文件），按删除列删掉，
 * 删空、镜像里也已经没有的目录一并删掉。挪到位的途中出错，已经落回的路径在 context.applied 里点名。`.git` 里的东西永远不落。
 */
export async function applyMirrorChanges(
  manifest: SandboxManifest,
  selection: {
    created: readonly string[]
    modified: readonly string[]
    deleted: readonly string[]
  },
  signal?: AbortSignal,
  fingerprint?: string
): Promise<Omit<SandboxApplyResult, 'sandboxId'>> {
  const applied: string[] = []
  let stage: Nullable<string> = null
  let failure: Optional<AppError>
  const { root, source } = manifest.record
  try {
    signal?.throwIfAborted()
    const outside = (list: readonly string[]): string[] =>
      list.filter((path) => !isGitInternalPath(path))
    const created = outside(selection.created)
    const modified = outside(selection.modified)
    const deleted = outside(selection.deleted)
    const skippedGit =
      created.length + modified.length + deleted.length <
      selection.created.length + selection.modified.length + selection.deleted.length
    const deletedSet = new Set(deleted)
    const removeFirst = new Set<string>()
    const conflicts: SandboxConflict[] = []
    // 上级路径：源目录里已经存在的每一级都必须是真目录。是这次要删的文件或链接（镜像把它换成了目录）就先删；否则落回会穿过它写到别处，算冲突。
    for (const path of [...created, ...modified]) {
      const blocker = await blockingAncestor(source, path, signal)
      if (!blocker) continue
      if (deletedSet.has(blocker.path)) removeFirst.add(blocker.path)
      else
        conflicts.push(
          blocker.link
            ? {
                path,
                reason: 'link',
                message: `上级路径 ${blocker.path} 在源目录里是符号链接，落回会写到源目录外`,
              }
            : {
                path,
                reason: 'changed',
                message: `上级路径 ${blocker.path} 在源目录里是文件，不是目录`,
              }
        )
    }
    const underRemoved = (path: string): boolean =>
      [...removeFirst].some((ancestor) => path.startsWith(`${ancestor}/`))
    for (const [kind, list] of [
      ['created', created],
      ['modified', modified],
      ['deleted', deleted],
    ] as const) {
      for (const path of list) {
        signal?.throwIfAborted()
        // 上级要先删掉的新增路径，落回时是一个全新的目录，不看源目录里经过那个链接或文件能找到什么。
        if (kind === 'created' && underRemoved(path)) continue
        const conflict = await conflictOf(source, manifest, path, kind, signal)
        if (conflict) conflicts.push(conflict)
      }
    }
    if (!isEmpty(conflicts)) throw sandboxApplyConflict(conflicts)

    const kinds = new Map<string, 'created' | 'modified' | 'deleted'>([
      ...created.map((path) => [path, 'created'] as const),
      ...modified.map((path) => [path, 'modified'] as const),
      ...deleted.map((path) => [path, 'deleted'] as const),
    ])
    const sourceVersions = new Map<string, Nullable<string>>()
    for (const path of kinds.keys()) {
      const blocker = await blockingAncestor(source, path, signal)
      if (blocker && !removeFirst.has(blocker.path))
        throw sandboxApplyConflict([
          { path, reason: 'link', message: '源路径的上级在核对期间改变了' },
        ])
      sourceVersions.set(
        path,
        underRemoved(path) ? null : await sandboxEntryVersion(join(source, path), signal)
      )
    }
    const mirrorVersions = new Map<string, Nullable<string>>()
    for (const path of [...created, ...modified])
      mirrorVersions.set(path, await sandboxEntryVersion(join(root, path), signal))
    // 最后一遍全量核对发生在暂存完成之后；随后每项真正 rename/unlink 前再核对本项。
    const verifySource = async (path: string, beforeRemoval = false): Promise<void> => {
      const current = isEmpty(applied) ? signal : undefined
      const blocker = await blockingAncestor(source, path, current)
      if (blocker && !(beforeRemoval && removeFirst.has(blocker.path)))
        throw sandboxApplyConflict([
          { path, reason: 'link', message: '源路径的上级在暂存期间改变了' },
        ])
      if (beforeRemoval && underRemoved(path)) return
      const conflict = await conflictOf(source, manifest, path, kinds.get(path)!, current)
      if (conflict) throw sandboxApplyConflict([conflict])
      if ((await sandboxEntryVersion(join(source, path), current)) !== sourceVersions.get(path))
        throw sandboxApplyConflict([
          { path, reason: 'changed', message: '源文件内容在暂存期间改变了' },
        ])
    }

    // 暂存：新增与覆盖的内容先拷进源目录里的临时目录（同一个文件系统，最后一步是原子的改名），拷不全就什么都不落。
    const writes = [...created, ...modified]
    const staged: Array<{ path: string; staged: string }> = []
    if (!isEmpty(writes)) stage = await mkdtemp(join(source, '.velaros-sandbox-'))
    // 暂存目标互相独立；每批全部收束后才传播失败，避免清理时仍有写入。
    for (let start = 0; start < writes.length; start += 16) {
      signal?.throwIfAborted()
      const batch = writes.slice(start, start + 16)
      const results = await Promise.allSettled(
        batch.map(async (path, offset) => {
          const stagedPath = join(stage!, String(start + offset))
          await stageEntry(join(root, path), stagedPath, signal)
          return { path, staged: stagedPath }
        })
      )
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason
        staged.push(result.value)
      }
    }
    for (const path of kinds.keys()) await verifySource(path, true)
    // 只读复核互相独立；整批结束之后才允许清理或进入提交阶段。
    for (let start = 0; start < staged.length; start += 16) {
      signal?.throwIfAborted()
      const results = await Promise.allSettled(
        staged.slice(start, start + 16).map(async (entry) => {
          const expected = mirrorVersions.get(entry.path)
          if (
            (await sandboxEntryVersion(entry.staged, signal)) !== expected ||
            (await sandboxEntryVersion(join(root, entry.path), signal)) !== expected
          )
            throw sandboxChangedSinceDiff()
        })
      )
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason
      }
    }
    if (fingerprint) {
      const current = await diffMirror(manifest, await scanTree(root, signal), {
        textDiffs: false,
        signal,
      })
      if (current.fingerprint !== fingerprint) throw sandboxChangedSinceDiff()
    }
    signal?.throwIfAborted()
    const beforeCommit = async (path: string): Promise<void> => {
      await verifySource(path)
      // 首次提交前的异步核对也可取消；已有提交则继续收敛并保留真实结果。
      if (isEmpty(applied)) signal?.throwIfAborted()
    }
    // 从首个目标提交开始完成这批操作；不以晚到的取消覆盖已经写入的事实。
    for (const path of removeFirst) {
      await beforeCommit(path)
      await unlink(join(source, path))
      applied.push(path)
    }
    for (const entry of staged) {
      await moveIntoPlace(entry.staged, join(source, entry.path), () => beforeCommit(entry.path))
      applied.push(entry.path)
    }
    for (const path of deleted) {
      if (removeFirst.has(path)) continue
      await beforeCommit(path)
      await unlink(join(source, path))
      applied.push(path)
    }
    await removeEmptiedDirectories(root, source, deleted)
    return { created, modified, deleted, skippedGit }
  } catch (error) {
    failure = sandboxApplyFailure(error, applied)
    throw failure
  } finally {
    if (stage) {
      await rm(stage, { recursive: true, force: true }).catch((error: unknown) => {
        // 清理失败也必须保留已提交路径；已有落回错误时同时保留原因，不让 finally 覆盖它。
        const cleanupError = AppError.from(error)
        const outcome = failure ?? sandboxApplyFailure(cleanupError, applied)
        throw new AppError(
          outcome.code,
          failure
            ? `${outcome.message}；暂存目录清理失败：${cleanupError.message}`
            : `${outcome.message}（暂存目录清理失败）`,
          outcome,
          { ...outcome.context, cleanupError, stagingDirectory: stage }
        )
      })
    }
  }
}
