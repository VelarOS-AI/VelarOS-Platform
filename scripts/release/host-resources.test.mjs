import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('host resources resolve local imports, detect drift and leave product adapters alone', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'host-resources-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const desktop = join(root, 'desktop')
  const ade = join(root, 'ade')
  for (const [dir, name, paths] of [
    [
      desktop,
      'velaros-desktop',
      [
        'src/main/domain/rules',
        'src/main/infrastructure/storage',
        'src/main/infrastructure/native',
        'scripts/build',
      ],
    ],
    [ade, 'velaros-workbench', ['src/main/updates', 'src/main/conversation', 'scripts/release']],
  ]) {
    for (const path of paths) await mkdir(join(dir, path), { recursive: true })
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name }))
  }
  const run = (mode) =>
    spawnSync(
      process.execPath,
      [join(import.meta.dirname, 'host-resources.mjs'), mode, desktop, ade],
      { encoding: 'utf8' }
    )
  const adapter = join(ade, 'src/main/updates/WorkbenchCoreUpdate.ts')
  await writeFile(adapter, 'product')
  const write = run('--write')
  assert.equal(write.status, 0, write.stderr)
  assert.equal(run('--check').status, 0)
  assert.equal(await readFile(adapter, 'utf8'), 'product')
  const assembly = join(ade, 'src/main/updates/CoreUpdateAssembly.ts')
  assert.match(await readFile(assembly, 'utf8'), /from '\.\/CoreUpdateReuse'/u)
  assert.match(
    await readFile(join(desktop, 'src/main/infrastructure/storage/CoreUpdateAssembly.ts'), 'utf8'),
    /from '\.\.\/\.\.\/domain\/rules\/CoreUpdateReuse'/u
  )
  await appendFile(assembly, '// drift')
  const result = run('--check')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /drift: .*CoreUpdateAssembly\.ts/u)
  assert.match(await readFile(assembly, 'utf8'), /drift$/u)
})
