import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import JSZip from 'jszip'

const cli = fileURLToPath(new URL('./velaros-mod.mjs', import.meta.url))
const manifest = JSON.stringify({
  module: {
    id: 'example:fixture',
    version: '1.0.0',
    apiVersion: 1,
    provides: [],
    requires: [],
    optionalRequires: [],
    permissions: [],
    isolation: 'in-process',
  },
})
const generatedText = 'export const example = 1;\n'.repeat(50_000)

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'velaros-mod-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

function runMod(cwd, ...args) {
  const result = spawnSync('bun', [cli, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  })
  if (result.error) throw result.error
  return result
}

test('pack stores a highly compressible file and produces a deterministic, valid archive', async (t) => {
  const root = await fixture(t)
  const source = join(root, 'source')
  await mkdir(source)
  await writeFile(join(source, 'velaros.mod.json'), manifest)
  await writeFile(join(source, 'z-generated.js'), generatedText)
  await writeFile(join(source, 'é-notes.md'), 'notes\n')
  const first = runMod(root, 'pack', source, 'first.velarmod')
  assert.equal(first.status, 0, first.stderr)
  const next = runMod(root, 'pack', source, 'second.velarmod')
  assert.equal(next.status, 0, next.stderr)

  const bytes = await readFile(join(root, 'first.velarmod'))
  assert.deepEqual(bytes, await readFile(join(root, 'second.velarmod')))
  const archive = await JSZip.loadAsync(bytes, { checkCRC32: true })
  assert.deepEqual(Object.keys(archive.files), ['velaros.mod.json', 'z-generated.js', 'é-notes.md'])
  assert.equal(await archive.file('z-generated.js').async('string'), generatedText)
  const checked = runMod(root, 'validate', 'first.velarmod')
  assert.equal(checked.status, 0, checked.stderr)
  const inspected = runMod(root, 'inspect', 'first.velarmod')
  assert.equal(inspected.status, 0, inspected.stderr)
  const details = JSON.parse(inspected.stdout)
  assert.equal(details.id, 'example:fixture')
  assert.equal(details.fileCount, 3)
})

test('validate checks all archive limits before verifying content, while preserving CRC rejection', async (t) => {
  const root = await fixture(t)
  const marker = Buffer.from('an ordinary stored marker')
  const zip = new JSZip()
  zip.file('velaros.mod.json', manifest)
  zip.file('marker.txt', marker, { compression: 'STORE' })

  async function writeArchive(name) {
    const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
    const offset = bytes.indexOf(marker)
    assert.notEqual(offset, -1)
    bytes[offset] ^= 1
    await writeFile(join(root, name), bytes)
  }

  await writeArchive('checksum.velarmod')
  const corrupted = runMod(root, 'validate', 'checksum.velarmod')
  assert.notEqual(corrupted.status, 0)
  assert.match(corrupted.stderr, /CRC32 不匹配：marker\.txt/u)

  zip.file('generated.js', generatedText)
  await writeArchive('compression.velarmod')
  const oversized = runMod(root, 'validate', 'compression.velarmod')
  assert.notEqual(oversized.status, 0)
  assert.match(oversized.stderr, /压缩比异常：generated\.js/u)
})
