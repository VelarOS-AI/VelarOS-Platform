import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

import { conversationExecution } from './ConversationExecution'
import { HostReleaseFeedServer } from './HostReleaseFeedServer'
import { ReleaseUpdateEvents } from './ReleaseUpdateEvents'

void test('the checked-in host runtime matches the local Platform snapshot', async () => {
  const manifest = JSON.parse(await readFile('resources/host-runtime.json', 'utf8'))
  const { name } = JSON.parse(await readFile('package.json', 'utf8'))
  assert.equal(manifest.consumer, name)
  assert.equal(manifest.schema, 1)
  assert.ok(Object.keys(manifest.files).length > 0)
  for (const [path, digest] of Object.entries(manifest.files)) {
    const source = (await readFile(path, 'utf8')).replaceAll('\r\n', '\n')
    assert.equal(createHash('sha256').update(source).digest('hex'), digest, path)
  }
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
