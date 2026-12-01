import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import { setupBun } from './setup-bun.mjs'

const version = '1.4.3'
const archiveBytes = Buffer.from('offline Bun ZIP fixture')
const digest = `sha256:${createHash('sha256').update(archiveBytes).digest('hex')}`

async function fixture(t, platform = 'linux', arch = 'x64') {
  const temporaryRoot = await realpath(tmpdir())
  const runnerTemp = await mkdtemp(join(temporaryRoot, 'velaros-setup-bun-test-'))
  t.after(async () => {
    assert.equal(dirname(await realpath(runnerTemp)), temporaryRoot)
    await rm(runnerTemp, { recursive: true, force: true })
  })
  return {
    packageManager: `bun@${version}`,
    platform,
    arch,
    runnerTemp,
    githubPath: join(runnerTemp, 'github-path'),
    systemRoot: join(runnerTemp, 'Windows'),
  }
}

function releaseFetch(target, sha256 = digest) {
  const calls = []
  return {
    calls,
    async fetch(url, options) {
      calls.push([url, options.headers.Accept])
      if (url.endsWith(`/tags/bun-v${version}`))
        return Response.json({
          assets: [
            { id: 1, name: `${target}-profile.zip`, digest },
            { id: 2, name: `${target}.zip`, digest: sha256 },
          ],
        })
      if (url.endsWith('/assets/2')) return new Response(archiveBytes)
      assert.fail(`unexpected GitHub request: ${url}`)
    },
  }
}

for (const [platform, arch, target] of [
  ['linux', 'x64', 'bun-linux-x64'],
  ['darwin', 'arm64', 'bun-darwin-aarch64'],
  ['win32', 'x64', 'bun-windows-x64'],
]) {
  test(`${platform}/${arch} verifies the selected ZIP and exports its Bun directory`, async (t) => {
    const config = await fixture(t, platform, arch)
    const request = releaseFetch(target)
    const commands = []
    await setupBun(config, {
      fetch: request.fetch,
      run(command, args) {
        commands.push([command, args])
        if (commands.length === 1) assert.deepEqual(readFileSync(args[1]), archiveBytes)
        return `${version}\n`
      },
    })

    const endpoint = 'https://api.github.com/repos/oven-sh/bun/releases'
    assert.deepEqual(request.calls, [
      [`${endpoint}/tags/bun-v${version}`, 'application/vnd.github+json'],
      [`${endpoint}/assets/2`, 'application/octet-stream'],
    ])
    const bin = (await readFile(config.githubPath, 'utf8')).trim()
    const directory = dirname(bin)
    const archive = join(directory, 'bun.zip')
    assert.equal(dirname(directory), config.runnerTemp)
    assert.equal(bin, join(directory, target))
    assert.deepEqual(
      commands,
      platform === 'win32'
        ? [
            [join(config.systemRoot, 'System32', 'tar.exe'), ['-xf', archive, '-C', directory]],
            [join(bin, 'bun.exe'), ['--version']],
          ]
        : [
            ['unzip', ['-q', archive, '-d', directory]],
            [join(bin, 'bun'), ['--version']],
          ]
    )
  })
}

test('a missing or mismatched checksum does not extract an archive', async (t) => {
  const config = await fixture(t)
  for (const checksum of ['', `sha256:${'0'.repeat(64)}`]) {
    await assert.rejects(
      setupBun(config, {
        fetch: releaseFetch('bun-linux-x64', checksum).fetch,
        run: () => assert.fail('unverified Bun archive was extracted'),
      }),
      /SHA-256/u
    )
  }
  await assert.rejects(readFile(config.githubPath), { code: 'ENOENT' })
})

test('an unexpected installed version is not added to PATH', async (t) => {
  const config = await fixture(t)
  await assert.rejects(
    setupBun(config, { fetch: releaseFetch('bun-linux-x64').fetch, run: () => '0.0.1' }),
    /Expected Bun 1\.4\.3, found 0\.0\.1/u
  )
  await assert.rejects(readFile(config.githubPath), { code: 'ENOENT' })
})

test('unsupported runners and imprecise versions fail before contacting GitHub', async (t) => {
  const config = await fixture(t)
  const fetch = () => assert.fail('unexpected GitHub request')
  await assert.rejects(setupBun({ ...config, arch: 'arm' }, { fetch }), /Unsupported Bun runner/u)
  await assert.rejects(
    setupBun({ ...config, packageManager: 'bun@latest' }, { fetch }),
    /Expected an exact Bun packageManager/u
  )
})
