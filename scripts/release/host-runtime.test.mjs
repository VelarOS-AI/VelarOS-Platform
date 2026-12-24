import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { buildHostRuntime, validateHostRuntime } from './host-runtime.mjs'
import { collectReleasePackages, selectReleasedPackages } from './releaseTopology.mjs'
import { safePackPackage } from './safe-package-pack.mjs'

test('standalone host release installs from the exact packed archive', async () => {
  const root = path.resolve(import.meta.dirname, '../..')
  const name = '@velaros-ai/host-runtime'
  const train = await collectReleasePackages(root)
  assert(!train.ordered.some((item) => item.manifest.name === name))
  const manifest = JSON.parse(await readFile(path.join(root, 'host-runtime/package.json'), 'utf8'))
  // Bun 1.4.3 会尝试从 npm 补装未标为 optional 的 peer，即使宿主已固定官方 URL。
  const base = '@velaros-ai/velaros'
  assert.equal(manifest.peerDependenciesMeta[base].optional, true)
  assert.match(
    manifest.devDependencies[base],
    /^https:\/\/github\.com\/VelarOS-AI\/VelarOS-Platform\/releases\/download\//u
  )
  const releaseTag = 'host-runtime@' + manifest.version
  const { ordered, rootManifest } = await collectReleasePackages(root, { releaseTag })
  assert.throws(() => selectReleasedPackages(rootManifest, ordered, 'host-runtime@0.0.0'))
  assert.throws(() => selectReleasedPackages(rootManifest, ordered, releaseTag, ['velaros']))
  const { packages } = selectReleasedPackages(rootManifest, ordered, releaseTag)
  assert.deepEqual(
    packages.map((item) => item.manifest.name),
    [name]
  )
  const [host] = packages
  buildHostRuntime(host.directory)
  const destination = await mkdtemp(path.join(tmpdir(), 'velaros-host-pack-'))
  try {
    await safePackPackage({ packageDirectory: host.directory, destination })
    const [file] = await readdir(destination)
    assert.equal(file, `velaros-ai-host-runtime-${manifest.version}.tgz`)
    await validateHostRuntime(host, path.join(destination, file))
  } finally {
    await rm(destination, { recursive: true, force: true })
  }
})
