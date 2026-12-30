import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { findPackageJSON, syncBuiltinESMExports } from 'node:module'
import files from 'node:fs/promises'
import { TaskScheduler } from '@velaros-ai/host-runtime/TaskScheduler'
import { EnvironmentManager, inspectEnvironment } from '@velaros-ai/host-runtime/EnvironmentManager'
import { ConversationScriptBoard } from '@velaros-ai/host-runtime/ConversationScripts'
import { interactionView } from '@velaros-ai/host-runtime/ConversationInteractions'

import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { test } from 'node:test'

import { conversationExecution } from '@velaros-ai/host-runtime/ConversationExecution'
import {
  CoreUpdateBlockSize,
  ElectronFrameworkPath,
  FrameworkHeaderBytes,
  FrameworkTailBytes,
  hashCoreUpdateBlocks,
  readCoreUpdateReuse,
} from '@velaros-ai/host-runtime/CoreUpdateReuse'
import { readMacCoreUpdateReuse } from '@velaros-ai/host-runtime/macCoreUpdateReuse.mjs'
import { UpdateDownloadCache } from '@velaros-ai/host-runtime/UpdateDownloadCache'
import { HostReleaseFeedServer } from '@velaros-ai/host-runtime/HostReleaseFeedServer'
import { ReleaseUpdateEvents } from '@velaros-ai/host-runtime/ReleaseUpdateEvents'

void test('Bash setup reuses local tools and verifies an approved install before reporting ready', async (t) => {
  const windows = process.platform === 'win32'
  if (!windows && process.platform !== 'darwin' && process.platform !== 'linux') return t.skip()
  const root = await mkdtemp(join(tmpdir(), 'velaros-bash-'))
  const originalPath = process.env.PATH
  const bash = join(root, windows ? 'bash.exe' : 'bash')
  const manager = join(root, windows ? 'winget.exe' : 'brew')
  const command = windows ? 'winget install --exact --id Git.Git' : 'brew install bash'
  const stat = files.stat
  try {
    process.env.PATH = root
    await writeFile(manager, '', { mode: 0o755 })
    // Hide real installations outside the fixture without invoking a package manager.
    t.mock.method(files, 'stat', async (path: string) => {
      if (path === bash || path === manager) return stat(path)
      throw Object.assign(new Error('outside fixture'), { code: 'ENOENT' })
    })
    syncBuiltinESMExports()
    const signal = new AbortController().signal
    const runs: string[] = []
    let approvals = 0
    const prepare = (enabled: boolean, approve: boolean, install: boolean) =>
      new EnvironmentManager({
        signal,
        language: 'en',
        allowed: () => enabled,
        model: async () => assert.fail('Bash has a fixed package'),
        approve: async (message) => {
          approvals++
          assert.ok(message.includes(command))
          return approve
        },
        run: async (value) => {
          runs.push(value)
          if (install) await writeFile(bash, '', { mode: 0o755 })
          return true
        },
      }).prepare('bash', 'Run a Bash script', signal)
    const ready = async () =>
      (await inspectEnvironment()).find((row) => row.tool === 'bash')?.available
    assert.equal(await ready(), false)
    assert.equal((await prepare(false, true, true)).status, 'unavailable')
    assert.equal(approvals, 0)
    assert.equal((await prepare(true, false, true)).status, 'declined')
    assert.deepEqual(runs, [])
    assert.equal((await prepare(true, true, false)).status, 'failed')
    assert.deepEqual(await prepare(true, true, true), { status: 'installed', executable: bash })
    assert.equal(await ready(), true)
    assert.deepEqual(await prepare(false, false, false), { status: 'available', executable: bash })
    assert.deepEqual(runs, [command, command])
    await rm(bash)
    const scheduler = (task: string, enabled = true) =>
      new TaskScheduler({
        root,
        task,
        signal,
        language: 'en',
        model: false,
        enabled: () => enabled,
        allowed: () => true,
        approve: async (message) => {
          assert.ok(message.includes(command))
          approvals++
          return true
        },
        run: async (value) => {
          runs.push(value)
          await writeFile(bash, '', { mode: 0o755 })
          return true
        },
      })
    for (const blocked of [scheduler('do not install'), scheduler(''), scheduler('test', false)]) {
      assert.equal((await blocked.requestTool('bash', 'test', signal)).status, 'unavailable')
    }
    const session = scheduler('run a script')
    const effects: string[] = []
    const request = () =>
      session.requestTool('bash', 'test', signal, (effect) => effects.push(effect))
    const [one, two] = await Promise.all([request(), request()])
    assert.deepEqual(one, { status: 'installed', executable: bash })
    assert.deepEqual(one, two)
    assert.deepEqual(effects, ['unknown', 'committed'])
    assert.equal(JSON.parse(session.environment().preparedTools).bash, bash)
    assert.deepEqual(runs, [command, command, command])
    await assert.rejects(session.requestTool('bash; pwd', 'test', signal), { code: 'VALIDATION' })
    await assert.rejects(session.requestTool('bash', 'test', AbortSignal.abort()), {
      name: 'AbortError',
    })
    assert.equal(approvals, 4)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    await rm(root, { recursive: true, force: true })
  }
})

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

void test('reuses a re-signed Electron Framework and preserves the exact release ZIP', {
  skip: process.platform !== 'darwin',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'velaros-framework-test-')))
  const target = join(root, 'VelarOS.app', ElectronFrameworkPath)
  const localApp = join(root, 'Installed.app')
  const local = join(localApp, ElectronFrameworkPath)
  const zip = join(root, 'release.zip')
  const middle = Buffer.concat([Buffer.alloc(1024 * 1024), randomBytes(3 * 1024 * 1024)])
  const header = randomBytes(FrameworkHeaderBytes)
  const tail = randomBytes(FrameworkTailBytes)
  const previous = Buffer.concat([
    Buffer.alloc(FrameworkHeaderBytes, 42),
    middle,
    Buffer.alloc(131072),
  ])
  try {
    await Promise.all([
      mkdir(dirname(target), { recursive: true }),
      mkdir(dirname(local), { recursive: true }),
    ])
    await writeFile(target, Buffer.concat([header, middle, tail]))
    await writeFile(local, previous)
    execFileSync('/usr/bin/zip', ['-q', '-7', zip, 'VelarOS.app/' + ElectronFrameworkPath], {
      cwd: root,
      env: { ...process.env, ZIPOPT: '' },
    })
    const archive = await readFile(zip)
    const published = await readMacCoreUpdateReuse(zip, 'VelarOS.app')
    assert.ok(published?.frameworkReplacement)
    const { frameworkReplacement, ...reuse } = published
    const legacy = readCoreUpdateReuse(reuse, archive.length)
    assert.equal(legacy.length, 1)
    assert.equal(legacy[0]?.frameworkReplacement, undefined)
    const entries = readCoreUpdateReuse({ reuse, frameworkReplacement }, archive.length)
    assert.ok(entries[0]?.frameworkReplacement)

    async function run(label: string) {
      const directory = join(root, label)
      const cache = new UpdateDownloadCache(directory, {
        version: '1.0.0',
        pendingDirectory: directory,
        reusableApp: localApp,
      })
      let transferred = 0
      const prepared = await cache.download(
        {
          version: '1.0.1',
          platform: 'darwin',
          arch: 'arm64',
          artifactRole: 'update-package',
          fileName: 'release.zip',
          sizeBytes: archive.length,
          sha256: createHash('sha256').update(archive).digest('hex'),
        },
        async (init) => {
          const range = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get('Range') ?? '')
          if (!range) {
            transferred += archive.length
            return new Response(new Uint8Array(archive))
          }
          const start = Number(range[1])
          const end = Number(range[2])
          const chunk = archive.subarray(start, end + 1)
          transferred += chunk.length
          return new Response(new Uint8Array(chunk), {
            status: 206,
            headers: { 'Content-Range': `bytes ${start}-${end}/${archive.length}` },
          })
        },
        AbortSignal.timeout(60_000),
        () => undefined,
        entries
      )
      assert.deepEqual(await readFile(prepared), archive)
      return transferred
    }

    assert.ok((await run('matching')) < archive.length / 20)
    assert.deepEqual(await readFile(local), previous)
    const changed = Buffer.from(previous)
    changed[FrameworkHeaderBytes] ^= 0xff
    await writeFile(local, changed)
    assert.equal(await run('different'), archive.length)
    assert.deepEqual(await readFile(local), changed)
  } finally {
    await rm(root, { recursive: true, force: true })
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
  await assert.rejects(execute(), /Python is unavailable/u)
  assert.equal(released, 1)
  assert.equal(stopped, 1)
  revoked.abort()
  assert.equal(available(), false)
  await assert.rejects(execute(), /Python is unavailable/u)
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

test('script cards use declared languages for previews and correct older cards from traces', () => {
  for (const [language, expected] of [
    ['bash', 'shell'],
    ['sh', 'shell'],
    ['shell', 'shell'],
    ['python', 'python'],
    ['node', 'node'],
  ]) {
    for (const preview of [true, false]) {
      const events = []
      const board = new ConversationScriptBoard((event) => events.push(event), {
        showScriptLanguage: true,
      })
      board.program('turn', {
        kind: 'execute',
        phase: 'start',
        runId: 'run',
        index: 0,
        ...(preview ? { language } : {}),
      })
      assert.equal(events[0].language, preview ? expected : 'node')
      board.trace({
        runId: 'run',
        turnId: 'turn',
        invocations: [],
        observation: {},
        executions: [
          {
            position: 0,
            executionId: 'exec',
            source: 'sample',
            language,
            status: 'succeeded',
            failure: null,
          },
        ],
      })
      assert.equal(events.at(-1).language, expected)
    }
  }
})

void test('Decision retries only length, grows the limit and uses just the last visible output', async () => {
  const { auxiliaryDecision } = await import('@velaros-ai/host-runtime/AuxiliaryDecision')
  const sent: any[] = []
  const options = {
    language: 'en' as const,
    allowed: () => true,
    model: async () => ({
      id: 'test',
      limits: {
        contextTokens: 65536,
        inputTokens: 48000,
        outputTokens: 16000,
        reasoningReserveTokens: 1024,
      },
      estimate: async () => ({ tokens: 500, precision: 'exact' as const, basis: 'test' }),
      async *stream(request: unknown) {
        sent.push(request)
        yield { type: 'reasoning' as const, text: 'hidden' }
        yield { type: 'text' as const, text: 'broken-' + sent.length }
        yield { type: 'finish' as const, reason: 'length' as const }
      },
    }),
  }
  assert.equal(
    await auxiliaryDecision(
      options,
      'task-decision',
      'decide',
      'sample',
      new AbortController().signal
    ),
    undefined
  )
  assert.deepEqual(
    sent.map((r) => r.outputTokens),
    [2048, 4096, 8192, 16000]
  )
  assert.match(sent[3].protocol, /truncated.*broken-3/s)
  assert.doesNotMatch(JSON.stringify(sent[3]), /broken-[12]|hidden/)
  assert.equal(new Set(sent.map((r) => r.budgetRequestId)).size, 4)
})
