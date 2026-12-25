import { readFile } from 'node:fs/promises'
import { findPackageJSON } from 'node:module'
import { ConversationScriptBoard } from '@velaros-ai/host-runtime/ConversationScripts'
import { interactionView } from '@velaros-ai/host-runtime/ConversationInteractions'

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { conversationExecution } from '@velaros-ai/host-runtime/ConversationExecution'
import { CoreUpdateBlockSize, hashCoreUpdateBlocks } from '@velaros-ai/host-runtime/CoreUpdateReuse'
import { HostReleaseFeedServer } from '@velaros-ai/host-runtime/HostReleaseFeedServer'
import { ReleaseUpdateEvents } from '@velaros-ai/host-runtime/ReleaseUpdateEvents'

void test('ZIP block digests follow entry offsets across irregular read chunks', async () => {
  const data = Buffer.alloc(CoreUpdateBlockSize * 2 + 13, 0xab)
  data[CoreUpdateBlockSize] = 0xff
  async function* stream() {
    yield data.subarray(0, 29)
    yield data.subarray(29, CoreUpdateBlockSize + 45)
    yield data.subarray(CoreUpdateBlockSize + 45)
  }
  const digest = (from: number, to: number) =>
    createHash('sha256').update(data.subarray(from, to)).digest('hex')
  assert.deepEqual(await Array.fromAsync(hashCoreUpdateBlocks(stream())), [
    digest(0, CoreUpdateBlockSize),
    digest(CoreUpdateBlockSize, CoreUpdateBlockSize * 2),
    digest(CoreUpdateBlockSize * 2, data.length),
  ])
})

void test('metadata HEAD and GET use the verified transformation and bypass package cache', async () => {
  const raw = 'version: 2'
  const selected = raw + '\npath: binary.zip'
  const metadata = {
    platform: 'win32',
    fileName: 'release.yml',
    format: 'yml',
    artifactRole: 'update-metadata',
    sizeBytes: raw.length,
    sha256: createHash('sha256').update(raw).digest('hex'),
  }
  let upstream = raw
  let rewrites = 0
  const feed = new HostReleaseFeedServer(
    [metadata],
    async () => new Response(upstream),
    () => assert.fail('metadata must be verified before use'),
    async (value) => {
      rewrites++
      assert.equal(value.toString(), raw)
      return Buffer.from(selected)
    }
  )
  try {
    const url = (await feed.listen()) + 'latest.yml'
    const head = await fetch(url, { method: 'HEAD' })
    assert.equal(head.headers.get('content-length'), String(selected.length))
    assert.equal(await head.text(), '')
    const get = await fetch(url)
    assert.equal(await get.text(), selected)
    assert.equal(get.headers.get('content-length'), head.headers.get('content-length'))
    assert.equal((await fetch(url, { headers: { range: 'bytes=0-2' } })).status, 416)
    upstream = 'version: 3'
    assert.equal((await fetch(url)).status, 502)
    assert.equal(rewrites, 2)
  } finally {
    await feed.close()
  }
})

void test('a mismatched partial response cannot be passed to the updater', async () => {
  const artifact = {
    platform: 'win32',
    fileName: 'binary.zip',
    format: 'zip',
    artifactRole: 'update-package',
    sizeBytes: 8,
    sha256: '',
  }
  const feed = new HostReleaseFeedServer(
    [artifact],
    async () => new Response('xy', { status: 206, headers: { 'Content-Range': 'bytes 2-3/8' } })
  )
  try {
    const url = (await feed.listen()) + artifact.fileName
    const result = await fetch(url, { headers: { Range: 'bytes=1-2' } })
    assert.equal(result.status, 502)
    assert.equal(result.headers.has('content-range'), false)
    assert.equal(await result.text(), '')
  } finally {
    await feed.close()
  }
})

void test('a failed check on a retired stream cannot cancel a fresh connection', async () => {
  const first = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const resumed = Promise.withResolvers<void>()
  const errors: unknown[] = []
  let cancelled = 0
  let checks = 0
  const events = new ReleaseUpdateEvents(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('event: release\n\n'))
          },
          cancel() {
            cancelled++
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } }
      ),
    async () => {
      if (++checks === 1) {
        entered.resolve()
        await first.promise
      } else resumed.resolve()
    },
    (error) => errors.push(error)
  )
  try {
    events.start()
    await entered.promise
    events.reconnect()
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(cancelled, 1)
    first.reject(new Error('retired'))
    await resumed.promise
    assert.equal(cancelled, 1)
    assert.deepEqual(errors, [])
  } finally {
    events.dispose()
  }
  assert.equal(cancelled, 2)
})

void test('a complete oversized SSE line is rejected before dispatch', async () => {
  const failure = Promise.withResolvers<unknown>()
  let count = 0
  const events = new ReleaseUpdateEvents(
    async () =>
      new Response('event: release\ndata: ' + 'x'.repeat(8193) + '\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      }),
    async () => {
      count++
    },
    failure.resolve
  )
  try {
    events.start()
    assert.match(String(await failure.promise), /line is too long/u)
    assert.equal(count, 0)
  } finally {
    events.dispose()
  }
})

void test('a Python pipe rechecks its generation after admission and releases the lease', async () => {
  const cwd = process.cwd()
  const signal = new AbortController().signal
  const unexpected = async (): Promise<never> => assert.fail('no process may start')
  const execution = {
    cwd,
    directory: cwd,
    executable: process.execPath,
    host: {
      runCommand: unexpected,
      listBackgroundTasks: unexpected,
      refreshShellEnvironment: unexpected,
      terminateBackgroundTask: unexpected,
    },
  }
  const revoked = new AbortController()
  let generation = 'one'
  let released = 0
  let stopped = 0
  const { node, available } = conversationExecution(execution, {
    signal,
    current: () => ({ generation, executable: process.execPath, revoked: revoked.signal }),
    watch: () => () => {
      stopped++
    },
    async acquire() {
      generation = 'two'
      return {
        async release() {
          released++
        },
      }
    },
  })
  const execute = () =>
    node.execute(
      {
        cwd,
        source: 'console.log(42)',
        environment: {},
        pipe: [{ language: 'python', code: 'print(input())' }],
      },
      () => {},
      signal
    )
  assert.equal(available(), true)
  await assert.rejects(execute(), /Python Feature is unavailable/u)
  assert.equal(released, 1)
  assert.equal(stopped, 1)
  revoked.abort()
  assert.equal(available(), false)
  await assert.rejects(execute(), /Python Feature is unavailable/u)
  assert.equal(released, 1)
})

test('published subpaths load with the consumer Platform instance', async () => {
  const base = '@velaros-ai/velaros'
  const host = import.meta.resolve('@velaros-ai/host-runtime/ConversationExecution')
  assert.equal(findPackageJSON(base, host), findPackageJSON(base, import.meta.url))
  const pkg = JSON.parse(
    await readFile(new URL(import.meta.resolve('@velaros-ai/host-runtime/package.json')), 'utf8')
  )
  for (const key of Object.keys(pkg.exports)) {
    const specifier = pkg.name + key.slice(1)
    if (key !== './package.json' && !key.endsWith('.ps1') && !key.endsWith('.cjs'))
      await import(specifier)
  }
})

test('both native helpers have the correct product identity', async () => {
  for (const product of ['desktop', 'workbench']) {
    const prefix = '@velaros-ai/host-runtime/' + product + '/'
    const read = async (file) => readFile(new URL(import.meta.resolve(prefix + file)), 'utf8')
    const ps = await read('windows-maintenance.ps1')
    const worker = await read('windows-update.cjs')
    assert(!ps.includes('__PRODUCT__') && !worker.includes('__PRODUCT__'))
    assert(ps.includes('com.velaros.' + product + ':data:1'))
    assert(worker.includes("const desktop = '" + product + "' === 'desktop'"))
  }
})

test('script language and approval detail remain scoped to each host', () => {
  const event = { kind: 'shell', phase: 'start', runId: 'run', index: 1 }
  const request = {
    id: 'request',
    kind: 'confirmation',
    message: 'Allow?',
    detail: { purpose: 'capability' },
  }
  for (const enabled of [true, false]) {
    const events = []
    new ConversationScriptBoard((value) => events.push(value), {
      showScriptLanguage: enabled,
    }).program('turn', event)
    assert.equal(events[0]?.language, enabled ? 'shell' : undefined)
    assert.equal(
      interactionView('run', request, enabled ? 'capability' : undefined).showDetails,
      enabled || undefined
    )
  }
})
