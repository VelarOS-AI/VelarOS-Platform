// 用途：按官方 GitHub 标签验证发行身份，并同步两个宿主的安装声明和摘要。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { verifyArchive } from './snapshot.mjs'

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
function github(endpoint, asset = false) {
  const data = execFileSync(
    'gh',
    ['api', ...(asset ? ['-H', 'Accept: application/octet-stream'] : []), endpoint],
    { maxBuffer: 128 * 1024 * 1024, timeout: 120000 }
  )
  return asset ? data : JSON.parse(data)
}
export async function readRelease(ref, request = github) {
  return loadRelease(ref, request, false)
}
/** 显式的候选路径。常规同步仍只接受正式版本。 */
export async function readCandidate(ref, request = github) {
  return loadRelease(ref, request, true)
}
async function loadRelease(ref, request, candidate) {
  const match = /^(v|host-runtime@|host-build@|engineering@|ui@)(\d+\.\d+\.\d+)$/u.exec(ref)
  assert(match, 'Expected a stable Platform, host or UI tag')
  const [, prefix, version] = match
  const key = prefix === 'v' ? 'platform' : prefix.slice(0, -1)
  const ui = key === 'ui'
  const tag = ui ? 'v' + version : ref
  const repository = 'VelarOS-AI/VelarOS-' + (ui ? 'UI' : 'Platform')
  const api = 'repos/' + repository + '/'
  const release = await request(api + 'releases/tags/' + tag)
  assert.equal(release.tag_name, tag)
  assert(
    !release.draft && release.prerelease === candidate,
    'Unexpected publication state (draft or prerelease) for ' + ref
  )
  const { object } = await request(api + 'git/ref/tags/' + tag)
  assert.equal(object.type, 'commit')
  assert.match(object.sha, /^[a-f0-9]{40}$/u)
  async function download(name) {
    const asset = release.assets.find((a) => a.name === name)
    assert(asset && Number.isSafeInteger(asset.id), 'Missing ' + name)
    const bytes = await request(api + 'releases/assets/' + asset.id, true)
    assert.equal(bytes.length, asset.size)
    assert.equal('sha256:' + sha(bytes), asset.digest)
    return bytes
  }
  const names = key === 'platform' ? ['velaros', 'capabilities'] : [key]
  let receipt
  if (!ui) {
    receipt = JSON.parse(await download('release-manifest.json'))
    assert.equal(receipt.sourceSha, object.sha)
    assert.equal(receipt.releaseTag, tag)
    assert.equal(receipt.packages.length, names.length)
    const validation = await download('release-validation.json')
    assert.equal(sha(validation), receipt.validationReceipt.sha256)
    assert.equal(JSON.parse(validation).sourceValidation.passed, true)
  }
  const archives = []
  for (const short of names) {
    const name = '@velaros-ai/' + short
    const fileName = 'velaros-ai-' + short + '-' + version + '.tgz'
    const bytes = await download(fileName)
    const entry = {
      name,
      version,
      fileName,
      sizeBytes: bytes.length,
      sha256: sha(bytes),
      integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
    }
    const url =
      'https://github.com/' +
      repository +
      '/releases/download/' +
      encodeURIComponent(tag) +
      '/' +
      fileName
    if (receipt) {
      const expected = receipt.packages.find((p) => p.name === name)
      for (const [k, v] of Object.entries({
        ...entry,
        url,
        releaseTag: tag,
        sourceSha: object.sha,
      }))
        assert.equal(expected?.[k], v, 'Release mismatch ' + name + ' ' + k)
    }
    const temp = await mkdtemp(join(tmpdir(), 'velaros-check-'))
    try {
      const file = join(temp, fileName)
      await writeFile(file, bytes)
      const manifest = await verifyArchive(file, entry)
      if (short === 'capabilities')
        assert.equal(manifest.dependencies['@velaros-ai/velaros'], archives[0].url)
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
    archives.push({ entry, url, bytes })
  }
  return { key, source: { repository, tag, sourceCommit: object.sha }, archives }
}
export function mergeSnapshot(snapshot, { key, source, archives }) {
  const next = structuredClone(snapshot)
  assert([1, 2].includes(next.schemaVersion) && Array.isArray(next.packages))
  const named = next.schemaVersion === 2
  if (named) next.sources[key] = { kind: 'github-release', ...source }
  else if (key === 'platform') Object.assign(next, source)
  for (const { entry } of archives) {
    const found = next.packages.filter((p) => p.name === entry.name)
    assert(found.length <= 1, 'Duplicate snapshot entry')
    const item = named
      ? { ...entry, source: key }
      : key === 'platform'
        ? entry
        : { ...entry, source }
    if (found.length) next.packages[next.packages.indexOf(found[0])] = item
    else next.packages.push(item)
  }
  return next
}
export function checkLock(lock, archives) {
  for (const field of ['overrides', 'resolutions']) assert(!Object.hasOwn(lock, field))
  for (const {
    entry: { name, integrity },
    url,
  } of archives) {
    const locked = lock.packages[name]
    assert.equal(locked?.[0], name + '@' + url)
    assert.equal(locked.at(-1), integrity)
    assert(!Object.keys(lock.packages).some((k) => k.endsWith('/' + name)))
    const root = lock.workspaces['']
    assert.equal(root.dependencies?.[name] ?? root.devDependencies?.[name], url)
    for (const ws of Object.values(lock.workspaces))
      for (const field of [
        'dependencies',
        'devDependencies',
        'optionalDependencies',
        'peerDependencies',
      ]) {
        if (ws[field]?.[name] !== undefined) assert.equal(ws[field][name], url)
      }
  }
}
/** 先核验全部字节。失败恢复清单和锁文件；只读模式不安装也不写入缓存。 */
export async function syncRelease(root, release, { validateOnly = false, parseLock, updateLock }) {
  const snapshotFile = join(root, 'resources/runtime-snapshot.json'),
    lockFile = join(root, 'bun.lock')
  const backups = new Map()
  const load = async (file) => {
    assert((await lstat(file)).isFile())
    const text = await readFile(file, 'utf8')
    backups.set(file, text)
    return text
  }
  const lock = parseLock(await load(lockFile))
  const current = JSON.parse(await load(snapshotFile))
  const next = mergeSnapshot(current, release)
  const changes = new Map()
  if (!isDeepStrictEqual(current, next))
    changes.set(snapshotFile, JSON.stringify(next, null, 2) + '\n')
  assert(Object.hasOwn(lock.workspaces, ''))
  for (const dir of Object.keys(lock.workspaces)) {
    assert(
      !dir ||
        (/^[\w@.-]+(?:\/[\w@.-]+)*$/u.test(dir) &&
          !dir.split('/').some((x) => x === '..' || x === '.'))
    )
    const file = resolve(root, dir, 'package.json')
    const original = await load(file)
    const manifest = JSON.parse(original)
    assert(!manifest.overrides && !manifest.resolutions)
    for (const { entry, url } of release.archives) {
      const fields = [
        'dependencies',
        'devDependencies',
        'optionalDependencies',
        'peerDependencies',
      ].filter((k) => Object.hasOwn(manifest[k] ?? {}, entry.name))
      if (
        !dir &&
        !fields.length &&
        (release.key.startsWith('host-') || release.key === 'engineering')
      )
        fields.push('devDependencies')
      if (!dir) assert(fields.length, 'Missing ' + entry.name)
      for (const field of fields) (manifest[field] ??= {})[entry.name] = url
    }
    if (!isDeepStrictEqual(JSON.parse(original), manifest))
      changes.set(file, JSON.stringify(manifest, null, 2) + '\n')
  }
  if (validateOnly) {
    assert(!changes.size, 'Consumer is not pinned to ' + release.source.tag)
    return checkLock(lock, release.archives)
  }
  for (const { entry, bytes } of release.archives) {
    const dir = join(root, 'build/runtime-packages', entry.sha256)
    await mkdir(dir, { recursive: true })
    const file = join(dir, entry.fileName)
    try {
      await writeFile(file, bytes, { flag: 'wx' })
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
    await verifyArchive(file, entry)
  }
  try {
    for (const [file, text] of changes) await writeFile(file, text)
    await updateLock(root)
    checkLock(parseLock(await readFile(lockFile, 'utf8')), release.archives)
  } catch (error) {
    for (const file of [...changes.keys(), lockFile]) await writeFile(file, backups.get(file))
    throw error
  }
}
