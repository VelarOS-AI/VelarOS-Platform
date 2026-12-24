import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { mergeSnapshot, checkLock, readRelease, syncRelease } from '@velaros-ai/host-build/consumer'
import { installedPackage, archivedOfficeFile } from '@velaros-ai/host-build/archive'
import {
  assertNodeRuntimePackageFiles,
  prepareNodeRuntimePackages,
} from '@velaros-ai/host-build/nodeRuntime'
import { verifyArchive } from '@velaros-ai/host-build/snapshot'
import { verifyWindowsArchiveUpdate } from '@velaros-ai/host-build/windowsUpdate'
import { windowsNodeLauncherPath } from '@velaros-ai/host-build/windowsNode'

test('build entry points have no Electron runtime dependency', async () => {
  assert.equal(typeof verifyWindowsArchiveUpdate, 'function')
  assert.match(windowsNodeLauncherPath, /bin\/node.exe$/u)
  const file = fileURLToPath(
    new URL('windows-node-launcher.cs', import.meta.resolve('@velaros-ai/host-build/windowsNode'))
  )
  assert.match(await readFile(file, 'utf8'), /__EXECUTABLE__/u)
  assert.equal(installedPackage('does-not-exist', process.cwd(), true), undefined)
  assert.equal(archivedOfficeFile('office/vendor/x'), true)
  await assert.rejects(verifyArchive(file, { sizeBytes: 1 }), /integrity/)
  await assert.rejects(readRelease('../invalid'), /stable/)
})
test('rejects unpublished tags and mismatched GitHub asset digests before unpacking', async () => {
  const release = {
    tag_name: 'v1.0.0',
    draft: true,
    assets: [{ name: 'velaros-ai-ui-1.0.0.tgz', id: 42, size: 1, digest: 'sha256:incorrect' }],
  }
  const request = async (path) => {
    if (path.includes('git/ref')) return { object: { type: 'commit', sha: 'a'.repeat(40) } }
    if (path.endsWith('/assets/42')) return Buffer.from('x')
    return release
  }
  await assert.rejects(readRelease('ui@1.0.0', request), /draft/)
  release.draft = false
  await assert.rejects(readRelease('ui@1.0.0', request), /sha256:incorrect/)
})

for (const schemaVersion of [1, 2]) {
  test('shared receipt, lock and rollback for schema ' + schemaVersion, async () => {
    const root = join(process.cwd(), 'consumer' + schemaVersion)
    await mkdir(join(root, 'resources'), { recursive: true })
    const snapshot = { schemaVersion, sources: {}, packages: [] }
    const name = '@velaros-ai/host-build',
      url = 'https://example.test/build.tgz'
    const source = { tag: 'host-build@1.0.0' },
      key = 'host-build'
    const archives = [{ entry: { name, integrity: 'expected' }, url }]
    const next = mergeSnapshot(snapshot, { key, source, archives })
    assert.equal(next.packages[0].source, schemaVersion === 1 ? source : key)
    assert.equal(snapshot.packages.length, 0)
    const lock = {
      workspaces: { '': { devDependencies: { [name]: url } } },
      packages: { [name]: [name + '@' + url, 'expected'] },
    }
    checkLock(lock, archives)
    lock.packages[name][1] = 'bad'
    assert.throws(() => checkLock(lock, archives))
    const files = {
      'resources/runtime-snapshot.json': snapshot,
      'bun.lock': lock,
      'package.json': { private: true },
    }
    for (const [path, obj] of Object.entries(files))
      await writeFile(join(root, path), JSON.stringify(obj))
    await assert.rejects(
      syncRelease(
        root,
        { key, source, archives: [] },
        {
          parseLock: JSON.parse,
          updateLock: () => {
            throw Error('install failed')
          },
        }
      ),
      /install failed/
    )
    for (const [path, obj] of Object.entries(files))
      assert.deepEqual(JSON.parse(await readFile(join(root, path), 'utf8')), obj)
  })
  test('nested dependencies and resource integrity ' + schemaVersion, async () => {
    const root = join(process.cwd(), 'resources' + schemaVersion)
    for (const [name, dependencies] of [
      ['@velaros-ai/velaros', {}],
      ['npm', {}],
      ['entry', { nested: '1.0.0' }],
      ['nested', {}],
    ]) {
      const dir = join(root, 'node_modules', name)
      await mkdir(dir, { recursive: true })
      await writeFile(
        join(dir, 'package.json'),
        JSON.stringify({ name, version: '1.0.0', dependencies })
      )
    }
    const output = join(root, 'output')
    await prepareNodeRuntimePackages(root, output, {
      defaults: ['entry'],
      extra: schemaVersion === 2 ? ['entry'] : [],
      serialize: schemaVersion === 1 ? JSON.stringify : undefined,
    })
    await access(join(output, 'node_modules/entry/node_modules/nested/package.json'))
    const { packages } = await assertNodeRuntimePackageFiles(output, ['entry'])
    assert.equal(packages.entry, '1.0.0')
    await writeFile(join(output, 'extra.js'), 'bad')
    await assert.rejects(assertNodeRuntimePackageFiles(output, ['entry']), /文件缺失/)
  })
}
