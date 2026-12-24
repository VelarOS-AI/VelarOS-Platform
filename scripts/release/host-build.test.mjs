import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { collectReleasePackages, selectReleasedPackages } from './releaseTopology.mjs'
import { safePackPackage } from './safe-package-pack.mjs'
import { validateHostBuild } from './host-build.mjs'
import engineering from '../../engineering/package.json' with { type: 'json' }
import build from '../../host-build/package.json' with { type: 'json' }
for (const manifest of [build, engineering]) {
  const id = manifest.name.split('/')[1]
  test(id + ' works without a runtime installation', async () => {
    const root = resolve(import.meta.dirname, '../..')
    const releaseTag = id + '@' + manifest.version
    const { ordered, rootManifest } = await collectReleasePackages(root, { releaseTag })
    const { packages } = selectReleasedPackages(rootManifest, ordered, releaseTag)
    assert.deepEqual(
      packages.map((item) => item.manifest.name),
      [manifest.name]
    )
    assert(!ordered.some((item) => item.directoryName === 'host-runtime'))
    assert(!(await collectReleasePackages(root)).ordered.some((item) => item.directoryName === id))
    assert.throws(() => selectReleasedPackages(rootManifest, ordered, id + '@0.0.0'))
    const destination = await mkdtemp(join(tmpdir(), 'velaros-build-pack-'))
    try {
      await safePackPackage({ destination, packageDirectory: packages[0].directory })
      await validateHostBuild(
        packages[0],
        join(destination, 'velaros-ai-' + id + '-' + manifest.version + '.tgz')
      )
    } finally {
      await rm(destination, { recursive: true, force: true })
    }
  })
}
