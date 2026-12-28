import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'bun:test'

import { syncWorkspaceScripts } from '../src/index.js'

test('the catalog reflects local exports and omits a deleted script', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workspace-scripts-'))
  const sync = () =>
    syncWorkspaceScripts(cwd, undefined, [
      { name: 'sample.js', content: 'export const original = 1', preload: true },
    ])
  try {
    const sample = (entries: Awaited<ReturnType<typeof sync>>) =>
      entries.find((entry) => entry.module === './scripts/sample.js')
    const entry = sample(await sync())!
    expect(entry.exports).toEqual(['original'])
    await writeFile(entry.documentationPath, 'export const replacement = 2')
    expect(sample(await sync())?.exports).toEqual(['replacement'])
    await rm(entry.documentationPath)
    expect(sample(await sync())).toBeUndefined()
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('source upgrades refresh only scripts still owned by the installer', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workspace-scripts-'))
  const file = (name: string) => join(cwd, 'scripts', name)
  const sync = (content: string) =>
    syncWorkspaceScripts(
      cwd,
      undefined,
      ['edited.js', 'managed.js', 'restored.js'].map((name) => ({ name, content }))
    )
  try {
    await sync('v1')
    await writeFile(file('edited.js'), 'my edit')
    await rm(file('restored.js'))
    await sync('v1')
    await writeFile(file('restored.js'), 'my replacement')
    await sync('v1')
    await sync('v2')
    expect(await readFile(file('edited.js'), 'utf8')).toBe('my edit')
    expect(await readFile(file('restored.js'), 'utf8')).toBe('my replacement')
    expect(await readFile(file('managed.js'), 'utf8')).toBe('v2')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('reading the empty script catalog does not leave a state directory', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workspace-scripts-'))
  try {
    expect(await syncWorkspaceScripts(cwd)).toEqual([])
    expect(await readdir(cwd)).toEqual(['scripts'])
    await writeFile(join(cwd, 'scripts', 'helper.js'), 'export const helper = 1')
    expect((await syncWorkspaceScripts(cwd))[0].exports).toEqual(['helper'])
    expect(await readdir(cwd)).toEqual(['scripts'])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})
