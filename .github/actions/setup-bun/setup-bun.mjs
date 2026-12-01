import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { appendFile, mkdtemp, readFile, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'

const releaseApi = 'https://api.github.com/repos/oven-sh/bun/releases'
const assetNames = {
  'linux-x64': 'bun-linux-x64',
  'darwin-arm64': 'bun-darwin-aarch64',
  'win32-x64': 'bun-windows-x64',
}

export async function setupBun(
  { packageManager, platform, arch, runnerTemp, githubPath, token, systemRoot },
  { fetch = globalThis.fetch, run = execFileSync } = {}
) {
  const version = /^bun@([0-9]+\.[0-9]+\.[0-9]+)$/u.exec(packageManager)?.[1]
  if (!version) throw new Error('Expected an exact Bun packageManager')
  const target = assetNames[`${platform}-${arch}`]
  if (!target) throw new Error(`Unsupported Bun runner: ${platform}-${arch}`)

  const request = async (path, accept) => {
    const response = await fetch(`${releaseApi}/${path}`, {
      headers: {
        Accept: accept,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(60_000),
    })
    if (!response.ok) throw new Error(`Bun release request failed (${response.status}): ${path}`)
    return response
  }

  const release = await request(`tags/bun-v${version}`, 'application/vnd.github+json')
  const { assets } = await release.json()
  const asset = assets.find((item) => item.name === `${target}.zip`)
  if (
    !Number.isSafeInteger(asset?.id) ||
    asset.id < 1 ||
    !/^sha256:[a-f0-9]{64}$/u.test(asset.digest)
  )
    throw new Error(`Missing release asset or SHA-256 for ${target}.zip`)

  const directory = await mkdtemp(join(runnerTemp, 'velaros-bun-'))
  const archive = join(directory, 'bun.zip')
  const download = await request(`assets/${asset.id}`, 'application/octet-stream')
  const hash = createHash('sha256')
  await pipeline(
    download.body,
    async function* (chunks) {
      for await (const chunk of chunks) {
        hash.update(chunk)
        yield chunk
      }
    },
    createWriteStream(archive, { flags: 'wx' })
  )
  if (`sha256:${hash.digest('hex')}` !== asset.digest)
    throw new Error(`SHA-256 mismatch for ${target}.zip`)

  const windows = platform === 'win32'
  const options = { encoding: 'utf8', timeout: 60_000, windowsHide: true }
  if (windows)
    run(join(systemRoot, 'System32', 'tar.exe'), ['-xf', archive, '-C', directory], options)
  else run('unzip', ['-q', archive, '-d', directory], options)
  const bin = join(directory, target)
  const executable = join(bin, windows ? 'bun.exe' : 'bun')
  const installed = run(executable, ['--version'], options).trim()
  if (installed !== version) throw new Error(`Expected Bun ${version}, found ${installed}`)

  await unlink(archive)
  await appendFile(githubPath, `${bin}\n`, 'utf8')
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { packageManager } = JSON.parse(
    await readFile(new URL('../../../package.json', import.meta.url), 'utf8')
  )
  await setupBun({
    packageManager,
    platform: process.platform,
    arch: process.arch,
    runnerTemp: process.env.RUNNER_TEMP,
    githubPath: process.env.GITHUB_PATH,
    token: process.env.GH_TOKEN,
    systemRoot: process.env.SystemRoot,
  })
}
