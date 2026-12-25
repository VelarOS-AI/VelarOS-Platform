// 用途：在两个产品的独立提交中验收正式下载地址，晋升时不重打包。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import {
  readCandidate,
  readRelease,
  syncRelease,
  checkLock,
} from '../../host-build/lib/consumer.mjs'
import { normalizeLockRequirements } from './sync-platform-consumer.mjs'

const plans = {
  desktop: [
    [
      'bun',
      'run',
      'test',
      '--',
      'tests/src/main/application/services/AgentConsoleService.test.ts',
      'tests/src/main/application/runtime/ConversationCancellation.test.ts',
      'tests/src/main/browser/BrowserService.test.ts',
    ],
    [
      'node',
      '--test',
      '--test-name-pattern',
      'a send that arrives while notes|cancelAll|deleting a session',
      'tests/scripts/conversation/runtime.test.mjs',
    ],
  ],
  workbench: [
    ['bun', 'test', './tests/workbench-adapter-ownership.test.ts'],
    ['bun', 'test', './tests/workbench-console-module.test.ts'],
    ['node', '--test', 'scripts/test/conversationRuntime.test.mjs'],
  ],
}
const json = async (file) => JSON.parse(await readFile(file, 'utf8'))
export const commands = (host) => [
  ['bun', 'install', '--frozen-lockfile', '--ignore-scripts'],
  ['bun', 'run', 'typecheck'],
  ...plans[host],
]
const parseLock = (text) => globalThis.Bun.JSONC.parse(text)

export function combination(releases) {
  const packages = releases
    .flatMap(({ source, archives }) => archives.map(({ entry }) => ({ ...entry, ...source })))
    .sort((a, b) => a.name.localeCompare(b.name))
  assert.deepEqual(
    packages.map((p) => p.name),
    ['capabilities', 'engineering', 'host-build', 'host-runtime', 'ui', 'velaros'].map(
      (name) => '@velaros-ai/' + name
    )
  )
  for (const { sourceCommit, sha256 } of packages) {
    assert.match(sourceCommit, /^[a-f0-9]{40}$/u)
    assert.match(sha256, /^[a-f0-9]{64}$/u)
  }
  assert.equal(packages[0].version, packages.at(-1).version)
  assert.equal(packages[0].sourceCommit, packages.at(-1).sourceCommit)
  return packages
}

export function assertAccepted(receipt, releases) {
  assert.deepEqual(receipt.packages, combination(releases))
  for (const host of Object.keys(plans)) {
    const result = receipt.hosts[host]
    assert.match(result.commit, /^[a-f0-9]{40}$/u)
    assert.deepEqual(
      result.tests,
      commands(host).map((command) => ({ command, passed: true }))
    )
  }
}

async function verify(host, path, temp, releases) {
  const root = join(temp, host)
  const git = (...args) => execFileSync('git', args, { cwd: path, encoding: 'utf8' }).trim()
  const commit = git('rev-parse', 'HEAD')
  assert.equal(
    git('status', '--porcelain', '--untracked-files=no'),
    '',
    'Commit host changes before acceptance'
  )
  const archive = join(temp, host + '.tar')
  git('archive', '-o', archive, commit)
  await mkdir(root)
  execFileSync('tar', ['-xf', archive, '-C', root])
  const manifest = await json(join(root, 'package.json'))
  assert.equal(manifest.name, 'velaros-' + host)
  assert(
    !Object.keys(manifest.patchedDependencies ?? {}).some((k) => k.startsWith('@velaros-ai/')),
    'Hosts may not patch a candidate'
  )
  for (const release of releases)
    await syncRelease(root, release, { parseLock, updateLock: normalizeLockRequirements })
  const tests = []
  for (const command of commands(host)) {
    const [program, ...args] = command
    execFileSync(program, args, {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, GH_TOKEN: '', GITHUB_TOKEN: '' },
    })
    const lock = parseLock(await readFile(join(root, 'bun.lock'), 'utf8'))
    checkLock(
      lock,
      releases.flatMap((r) => r.archives)
    )
    tests.push({ command, passed: true })
  }
  return { commit, tests }
}

function api(endpoint, ...args) {
  return JSON.parse(execFileSync('gh', ['api', endpoint, ...args], { encoding: 'utf8' }))
}
async function promote(receipt, releases, candidates, temp) {
  assertAccepted(receipt, releases)
  const name = 'host-compatibility.json'
  const bytes = JSON.stringify(receipt, null, 2) + '\n'
  const file = join(temp, name)
  await writeFile(file, bytes)
  const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex')
  const targets = []
  for (const {
    source: { repository, tag },
    key,
  } of candidates) {
    const base = 'repos/' + repository + '/releases/'
    const release = api(base + 'tags/' + tag)
    assert(release.prerelease && !release.draft)
    const asset =
      release.assets.find((a) => a.name === name) ??
      api(
        'https://uploads.github.com/' + base + release.id + '/assets?name=' + name,
        '--method',
        'POST',
        '-H',
        'Content-Type: application/json',
        '--input',
        file
      )
    assert.equal(asset.digest, digest)
    targets.push({ base, id: release.id, key, tag })
  }
  for (const { base, id, key, tag } of targets) {
    const state = api(base + id)
    assert.equal(state.tag_name, tag)
    assert(
      state.prerelease &&
        !state.draft &&
        state.assets.some((a) => a.name === name && a.digest === digest)
    )
    const result = api(
      base + id,
      '--method',
      'PATCH',
      '-F',
      'prerelease=false',
      '-f',
      'make_latest=' + (['platform', 'ui'].includes(key) ? 'true' : 'false')
    )
    assert(!result.prerelease && !result.draft)
    console.log(result.html_url)
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      desktop: { type: 'string' },
      ade: { type: 'string' },
      candidate: { type: 'string', multiple: true },
      promote: { type: 'boolean' },
      output: { type: 'string' },
    },
  })
  assert(values.desktop && values.ade && values.candidate?.length && values.output)
  const versions = await json(new URL('./host-versions.json', import.meta.url))
  const refs = Object.values(versions)
  assert(values.candidate.every((ref) => refs.includes(ref)))
  const load = () =>
    Promise.all(
      refs.map((ref) => (values.candidate.includes(ref) ? readCandidate(ref) : readRelease(ref)))
    )
  const releases = await load()
  const packages = combination(releases)
  const temp = await mkdtemp(join(tmpdir(), 'velaros-accept-'))
  try {
    const hosts = {}
    for (const [host, path] of Object.entries({ desktop: values.desktop, workbench: values.ade }))
      hosts[host] = await verify(host, resolve(path), temp, releases)
    const receipt = { schemaVersion: 1, packages, hosts }
    const current = await load()
    assertAccepted(receipt, current)
    await writeFile(resolve(values.output), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' })
    if (values.promote)
      await promote(
        receipt,
        current,
        current.filter((_, i) => values.candidate.includes(refs[i])),
        temp
      )
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
