import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rename, rm, writeFile, realpath, stat, access } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { x as extract, t as inspect } from 'tar'
import { z } from 'zod'
import { AppError } from '@velaros-ai/velaros/core/error'
import { PluginLimits as FeatureArchiveLimits } from '../features/FeatureArchivePolicy.js'
import unzip from 'extract-zip'
import { toolDirectory } from './LocalEnvironment.js'

export interface ToolAsset {
  name: string
  url: string
  digest: string
}
const releaseSchema = z.object({
  assets: z.array(z.object({ browser_download_url: z.string(), digest: z.string().nullish() })),
})
function matchPlatform(name: string) {
  const arch =
    process.arch === 'arm64'
      ? /(?:arm64|aarch64|universal)/iu
      : process.arch === 'x64'
        ? /(?:x86_64|amd64|x64|universal)/iu
        : undefined
  const os =
    process.platform === 'darwin'
      ? /darwin|macos|apple/iu
      : process.platform === 'win32'
        ? /windows|win32/iu
        : /linux/iu
  return (
    arch?.test(name) &&
    os.test(name) &&
    /\.(?:tar\.gz|zip)$/u.test(name) &&
    (!name.startsWith('cpython-') || name.endsWith('-install_only.tar.gz'))
  )
}

export async function releaseAssets(repository: string, signal: AbortSignal, transport = fetch) {
  const options = {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    credentials: 'omit' as const,
  }
  const response = await transport(
    'https://api.github.com/repos/' + repository + '/releases/latest',
    options
  )
  const base = 'https://github.com/' + repository + '/releases/'
  const result: ToolAsset[] = []
  function add(url: string, digest?: string | null) {
    const [tag, name, extra] = url.slice((base + 'download/').length).split('/')
    if (
      !url.startsWith(base + 'download/') ||
      !tag ||
      tag === '..' ||
      tag === '.' ||
      !name ||
      extra !== undefined ||
      !/^[\w+.-]+$/u.test(tag) ||
      !/^[\w+.~-]+$/u.test(name.replace(/%2B/giu, '+')) ||
      !matchPlatform(name) ||
      !digest ||
      !/^sha256:[a-f0-9]{64}$/u.test(digest)
    )
      return
    result.push({ name, url, digest })
  }
  if (response.ok) {
    for (const asset of releaseSchema.parse(await response.json()).assets)
      add(asset.browser_download_url, asset.digest)
  } else if (response.status === 403 || response.status === 429) {
    // 匿名 API 配额按出口 IP 共享。仅接受同仓库公开发行页中同时有下载链接和摘要的条目。
    const latest = await transport(base + 'latest', {
      ...options,
      method: 'HEAD',
      redirect: 'manual',
    })
    const target = latest.headers.get('location') ?? ''
    const tag = target.slice((base + 'tag/').length)
    if (!target.startsWith(base + 'tag/') || !/^[\w.-]+$/u.test(tag)) return []
    const list = await transport(base + 'expanded_assets/' + tag, options)
    if (list.ok)
      for (const row of (await list.text()).split('</li>')) {
        const href = row.match(/href="(\/[^"]+\/releases\/download\/[^"]+)"/u)?.[1]
        if (href) add('https://github.com' + href, row.match(/>(sha256:[a-f0-9]{64})</u)?.[1])
      }
  }
  return result
}

// 安装只写新目录。完成摘要和入口校验后一次性发布，保留便携包相对布局。
export async function installArchive(
  asset: ToolAsset,
  command: string,
  signal: AbortSignal,
  allowed: () => boolean,
  transport = fetch
) {
  const target = toolDirectory(command)
  await mkdir(dirname(target), { recursive: true })
  const dir = await mkdtemp(target + '-')
  try {
    const response = await transport(asset.url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
      credentials: 'omit',
    })
    if (!response.ok || !response.body) throw new AppError('NETWORK', 'Cannot download tool')
    const hash = createHash('sha256')
    const archive = join(dir, 'download')
    const root = join(dir, 'contents')
    await mkdir(root)
    let total = 0
    const reader = response.body.getReader()
    async function* chunks() {
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          total += value.length
          if (total > FeatureArchiveLimits.archiveBytes)
            throw new AppError('LIMIT', 'Archive too large')
          hash.update(value)
          yield value
        }
      } finally {
        await reader.cancel()
      }
    }
    await writeFile(archive, chunks(), { signal })
    if ('sha256:' + hash.digest('hex') !== asset.digest)
      throw new AppError('SECURITY', 'Tool digest mismatch')
    signal.throwIfAborted()
    if (asset.name.endsWith('.zip')) {
      let bytes = 0,
        files = 0
      await unzip(archive, {
        dir: root,
        onEntry(entry) {
          signal.throwIfAborted()
          bytes += entry.uncompressedSize
          if (
            ((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000 ||
            bytes > FeatureArchiveLimits.expandedBytes ||
            ++files > FeatureArchiveLimits.files
          )
            throw new AppError('VALIDATION', 'Unsafe ZIP')
        },
      })
    } else {
      let size = 0,
        count = 0,
        unsafe = false
      await inspect({
        file: archive,
        strict: true,
        onReadEntry: (entry) => {
          const path = entry.path
          size += entry.size ?? 0
          if (
            signal.aborted ||
            ++count > FeatureArchiveLimits.files ||
            size > FeatureArchiveLimits.expandedBytes ||
            path.startsWith('/') ||
            path.split(/[\\/]/u).includes('..')
          )
            unsafe = true
          if (
            !['File', 'Directory', 'SymbolicLink', 'Link'].includes(entry.type) ||
            entry.linkpath?.startsWith('/') ||
            (entry.linkpath &&
              !join(dirname(join(root, path)), entry.linkpath).startsWith(root + sep))
          )
            unsafe = true
        },
      })
      if (unsafe) throw new AppError('VALIDATION', 'Tool archive rejected')
      await extract({ file: archive, cwd: root, strict: true, preservePaths: false })
    }
    await rm(archive)
    const filename =
      process.platform === 'win32' ? (command === 'python3' ? 'python' : command) + '.exe' : command
    const folder = decodeURIComponent(asset.name).replace(/\.(tar\.gz|zip)$/u, '')
    for (const part of ['', 'bin', folder, join(folder, 'bin'), 'python/bin', 'python']) {
      const file = join(root, part, filename)
      const actual = await realpath(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return undefined
      })
      if (
        !actual ||
        !actual.startsWith((await realpath(root)) + sep) ||
        !(await stat(actual)).isFile()
      )
        continue
      await access(actual, constants.X_OK)
      if (command === 'rg' || command === 'python3') {
        const { stdout } = await promisify(execFile)(
          actual,
          command === 'python3' ? ['-I', '--version'] : ['--version'],
          { signal, cwd: root, timeout: 10000 }
        )
        if (!(command === 'rg' ? /^ripgrep \d/u : /^Python 3\./u).test(stdout))
          throw new AppError('SECURITY', 'Unexpected tool version')
      }
      const entry = relative(dir, file)
      await writeFile(join(dir, 'entry.txt'), entry, { flag: 'wx' })
      signal.throwIfAborted()
      if (!allowed()) throw new AppError('PERMISSION', 'Installation disabled')
      await rename(dir, target)
      return join(target, entry)
    }
    throw new AppError('UNAVAILABLE', 'Missing executable in release')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
