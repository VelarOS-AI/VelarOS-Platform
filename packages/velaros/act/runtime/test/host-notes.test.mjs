import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { baseNotes, baseText, done } from './support/model-turn.mjs'
import {
  createTestRuntime as createRuntime,
  createTestStorage,
  seedArchivedNote,
} from './support/runtime-fixture.mjs'

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'host-notes-'))
  const frames = []
  const options = async () => ({
    storage: await createTestStorage(dataDir),
    context: { maintenance: false },
  })
  const runtimeOptions = await options()
  const runtime = await createRuntime({
    ...runtimeOptions,
    model: {
      id: 'notes-test',
      limits: { contextTokens: 100000, inputTokens: 90000, outputTokens: 4096 },
      estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'host-notes-fixture' }),
      async *stream(request) {
        frames.push(request)
        yield* done(request)
      },
    },
  })
  t.after(async () => {
    await runtime.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  const session = await runtime.openSession('notes')
  return { runtime, session, options, frames, storage: runtimeOptions.storage }
}
async function write(session, key, body, baseRevision = 0) {
  return seedArchivedNote(session, { key, body, baseRevision })
}
async function run(session) {
  for await (const event of session.submit('查看当前工作区')) assert.notEqual(event.type, 'error')
}

test('INV-47 host archive/restore uses the model note version and changes the next real request', async (t) => {
  const f = await fixture(t)
  await f.session.context.ingest({ text: 'maintain notes' })
  await write(f.session, 'plan', 'HOST-NOTE-CONTENT-UNIQUE')
  const original = (await f.session.listNotes()).items[0]
  assert.equal(
    (await f.session.readNote({ key: 'plan', revision: 1 })).text,
    'HOST-NOTE-CONTENT-UNIQUE'
  )
  await run(f.session)
  // 段起点的驻留笔记在段底座里
  assert(baseNotes(f.frames.at(-1)).some((note) => note.key === 'plan' && note.bodyIncluded))
  assert.match(baseText(f.frames.at(-1)), /HOST-NOTE-CONTENT-UNIQUE/)
  const archived = await f.session.setNoteResident({
    key: 'plan',
    baseRevision: 1,
    resident: false,
  })
  assert.equal(archived.revision, 2)
  assert.equal(archived.resident, false)
  assert.equal(
    (await f.session.readNote({ key: 'plan', revision: 2 })).text,
    'HOST-NOTE-CONTENT-UNIQUE'
  )
  assert.equal((await f.session.context.read(original.ref)).record.ref.id, original.ref.id)
  await assert.rejects(
    f.session.setNoteResident({ key: 'plan', baseRevision: 1, resident: true }),
    { code: 'WORKSPACE_CONFLICT' }
  )
  await run(f.session)
  // 移出驻留后下一帧重建底座，笔记不再出现
  assert.doesNotMatch(baseText(f.frames.at(-1)), /HOST-NOTE-CONTENT-UNIQUE/)
  assert(!baseNotes(f.frames.at(-1)).some((note) => note.key === 'plan'))
  await f.runtime.close()
  const runtime = await createRuntime(await f.options())
  try {
    const session = await runtime.openSession('notes')
    assert.equal((await session.listNotes()).items[0].resident, false)
    await session.setNoteResident({ key: 'plan', baseRevision: 2, resident: true })
    assert.equal((await session.listNotes()).items[0].resident, true)
  } finally {
    await runtime.close()
  }
  await assert.rejects(f.session.listNotes(), /关闭/)
})

test('host note pages are bounded, revisions conflict, and empty sessions are readable', async (t) => {
  const f = await fixture(t)
  assert.deepEqual(await f.session.listNotes(), { items: [], nextAfter: null })
  await f.session.context.ingest({ text: 'notes' })
  await write(f.session, 'a', `${'x'.repeat(5000)}tail`)
  await write(f.session, 'b', 'other')
  const page = await f.session.listNotes({ limit: 1 })
  assert.equal(page.nextAfter, 'a')
  assert.equal((await f.session.listNotes({ after: page.nextAfter })).items[0].key, 'b')
  assert.deepEqual(
    (await f.session.readNote({ key: 'a', revision: 1, offset: 5000, limit: 4 })).text,
    'tail'
  )
  await assert.rejects(f.session.readNote({ key: 'a', revision: 1, limit: 32001 }), /分页/)
  await assert.rejects(f.session.readNote({ key: 'a', revision: 2 }), {
    code: 'WORKSPACE_CONFLICT',
  })
  await assert.rejects(
    f.session.setNoteResident({ key: 'missing', baseRevision: 0, resident: false }),
    { code: 'MEMORY_INPUT' }
  )
  assert.equal(f.frames.length, 0)
})

test('host note reads and directory pages only load their authorized note bodies', async (t) => {
  const f = await fixture(t)
  await f.session.context.ingest({ text: 'notes' })
  await write(f.session, 'z', 'missing body fixture')
  await write(f.session, 'b', 'second')
  await write(f.session, 'a', 'first')
  const titles = await f.storage.selectSnapshot('notes', [
    { titlePrefix: 'workspace:note:', latestPerTitle: true },
  ])
  const byKey = new Map(
    titles.records.map((record) => [record.title.slice('workspace:note:'.length), record.objectId])
  )
  const reads = []
  const get = f.storage.get.bind(f.storage)
  t.mock.method(f.storage, 'get', async (sessionId, objectId) => {
    reads.push(objectId)
    return objectId === byKey.get('z') ? null : get(sessionId, objectId)
  })

  const first = await f.session.listNotes({ limit: 1 })
  assert.deepEqual(
    first.items.map((item) => item.key),
    ['a']
  )
  assert.equal(first.nextAfter, 'a')
  assert.deepEqual(reads.splice(0), [byKey.get('a')])
  const second = await f.session.listNotes({ after: 'a', limit: 1 })
  assert.deepEqual(
    second.items.map((item) => item.key),
    ['b']
  )
  assert.equal(second.nextAfter, 'b')
  assert.deepEqual(reads.splice(0), [byKey.get('b')])
  assert.equal((await f.session.readNote({ key: 'a', revision: 1 })).text, 'first')
  assert.deepEqual(reads.splice(0), [byKey.get('a')])
  await assert.rejects(f.session.readNote({ key: 'z', revision: 1 }), { code: 'NOT_FOUND' })
  assert.deepEqual(reads.splice(0), [byKey.get('z')])

  await f.session.context.append({ kind: 'audit', title: 'search:history-reset', body: '{}' })
  reads.length = 0
  await assert.rejects(f.session.readNote({ key: 'a', revision: 1 }), { code: 'MEMORY_NOT_FOUND' })
  assert.deepEqual(await f.session.listNotes({ limit: 1 }), { items: [], nextAfter: null })
  assert.deepEqual(reads, [])
})
