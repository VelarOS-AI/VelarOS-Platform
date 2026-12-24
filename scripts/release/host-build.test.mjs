import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { collectReleasePackages, selectReleasedPackages } from './releaseTopology.mjs'
import { safePackPackage } from './safe-package-pack.mjs'
import { validateHostBuild } from './host-build.mjs'
import manifest from '../../host-build/package.json' with { type: 'json' }
test('build tools have independent identity and work without a runtime installation', async () => {
  const root = resolve(import.meta.dirname, '../..')
  const releaseTag = 'host-build@' + manifest.version
  const { ordered, rootManifest } = await collectReleasePackages(root, { releaseTag })
  const { packages } = selectReleasedPackages(rootManifest, ordered, releaseTag)
  assert.deepEqual(
    packages.map((item) => item.manifest.name),
    ['@velaros-ai/host-build']
  )
  assert(!ordered.some((item) => item.directoryName === 'host-runtime'))
  assert(
    !(await collectReleasePackages(root)).ordered.some(
      (item) => item.directoryName === 'host-build'
    )
  )
  assert.throws(() => selectReleasedPackages(rootManifest, ordered, 'host-build@0.0.0'))
  const destination = await mkdtemp(join(tmpdir(), 'velaros-build-pack-'))
  try {
    await safePackPackage({ destination, packageDirectory: packages[0].directory })
    await validateHostBuild(
      packages[0],
      join(destination, 'velaros-ai-host-build-' + manifest.version + '.tgz')
    )
  } finally {
    await rm(destination, { recursive: true, force: true })
  }
})
