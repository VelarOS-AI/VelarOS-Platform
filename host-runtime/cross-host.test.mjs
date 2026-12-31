// 由发行检查复制到两套隔离安装的父目录，所有模块都走候选包公开入口。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, rename, readFile, stat, utimes, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

function install(product) {
  const resolve = createRequire(new URL('./' + product + '/package.json', import.meta.url)).resolve
  return (name) => import(pathToFileURL(resolve('@velaros-ai/host-runtime/' + name)))
}
const desktop = install('desktop')
const ade = install('ade')

test('two installed hosts share one encrypted registry, refresh winner and last logout', async () => {
  const rootDir = join(import.meta.dirname, 'accounts')
  const store = async (load, productId) =>
    new (await load('SharedAccountStore')).SharedAccountStore({
      rootDir,
      productId,
      createDeviceId: async () => productId,
    })
  const d = await store(desktop, 'velaros.desktop')
  const a = await store(ade, 'velaros.workbench')
  const session = {
    account: { id: '__proto__', displayName: 'A', email: 'a@example.test', market: 'en' },
    sessionFamilyId: 'family',
    accessToken: 'access',
    accessExpiresAt: '2027-01-01',
    refreshToken: 'original-refresh',
    refreshExpiresAt: '2027-01-02',
  }
  await d.save(session)
  const child = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { SharedAccountStore } from '@velaros-ai/host-runtime/SharedAccountStore'
    const store = new SharedAccountStore({rootDir: process.argv[1], productId:'velaros.workbench'})
    console.log((await store.load()).account.id)
  `,
      rootDir,
    ],
    { cwd: join(import.meta.dirname, 'ade'), encoding: 'utf8' }
  )
  assert.equal(child.trim(), session.account.id)
  assert.deepEqual(await a.load(), session)
  assert.equal(await d.getDeviceId(), await a.getDeviceId())
  const raw = await readFile(join(rootDir, 'account-sessions.local-v1.bin'))
  assert.equal(raw.includes(session.refreshToken), false)
  const [desktopWon, winner] = await Promise.all([
    d.saveIfCurrent({ ...session, refreshToken: 'desktop' }, session.refreshToken),
    a.replaceSession(session, { ...session, refreshToken: 'ade' }),
  ])
  assert.equal(winner.refreshToken, desktopWon ? 'desktop' : 'ade')
  assert.deepEqual(await d.load(), winner)
  assert.equal(await d.clear(session), null)
  assert.equal(await a.disconnect(), false)
  assert.equal(await a.load(), null)
  assert.equal(await d.clear(winner), true)
})

test('invalid lock fails promptly, old owner cannot release successor', {
  timeout: 3000,
}, async () => {
  const rootDir = join(import.meta.dirname, 'locks')
  const lock = join(rootDir, '.account-sessions.lock')
  await mkdir(rootDir)
  await writeFile(lock, 'bad lock')
  await utimes(lock, 0, 0)
  const { SharedAccountStore } = await ade('SharedAccountStore')
  const store = new SharedAccountStore({
    rootDir,
    productId: 'ade',
    createDeviceId: async () => {
      await rename(lock, lock + '.retired')
      await mkdir(lock)
      return 'device'
    },
  })
  await assert.rejects(store.load(), { code: 'STORAGE' })
  await rename(lock, lock + '.invalid')
  await mkdir(lock)
  await utimes(lock, 0, 0)
  await store.load()
  assert((await stat(lock)).isDirectory())
})

const keys = generateKeyPairSync('ed25519')
const { canonicalizeCloudRoutingManifest } = await desktop('CloudRouting')
function signedRoute(issued, expires, revision = 4) {
  const payload = {
    schemaVersion: 1,
    market: 'cn',
    revision,
    issuedAt: new Date(issued).toISOString(),
    expiresAt: new Date(expires).toISOString(),
    websiteBaseUrl: 'https://velaros.cn:8433',
    cloudOrigins: [
      {
        id: 'signed',
        baseUrl: 'https://signed.test/api',
        enabled: true,
        priority: 10,
        dataSourceId: 'db',
      },
    ],
  }
  return {
    ...payload,
    attestation: {
      keyId: 'key',
      algorithm: 'ed25519',
      signature: sign(
        null,
        Buffer.from(canonicalizeCloudRoutingManifest(payload)),
        keys.privateKey
      ).toString('base64url'),
    },
  }
}

for (const [name, load] of [
  ['desktop', desktop],
  ['ade', ade],
]) {
  test(
    name + ' binds console identity to the host, records effects and respects revoked permission',
    async () => {
      const { createConsoleModule } = await load('ConsoleModule')
      const calls = [],
        effects = []
      const controller = new AbortController()
      const call = {
        invocation: { sessionId: 'child' },
        signal: controller.signal,
        recordEffect: (e) => effects.push(e),
      }
      const owner = name === 'desktop' ? 'invocation' : 'workspace'
      const expected = owner === 'workspace' ? 'parent' : 'child'
      const host = {
        sessionId: 'parent',
        owner,
        start: async (session, command) => {
          calls.push(session)
          return { task: { id: 'task', command, status: 'running' } }
        },
        list: async (session) => {
          calls.push(session)
          return []
        },
        read: async (session, id, cursor) => {
          calls.push(session)
          return { cursor, text: 'text', status: 'running', droppedChars: 3 }
        },
        stop: async (session) => {
          calls.push(session)
          return { terminated: true, statusAfter: 'stopped', message: 'ok' }
        },
      }
      const { operations } = createConsoleModule(host)
      const input = { command: 'hello', taskId: 'task', sessionId: 'other', cursor: 7 }
      assert.equal((await operations.start.run(input, call)).taskId, 'task')
      await operations.list.run(undefined, call)
      assert.equal((await operations.read.run(input, call)).droppedChars, 3)
      assert.equal((await operations.stop.run(input, call)).status, 'stopped')
      assert.deepEqual(calls, Array(4).fill(expected))
      assert.deepEqual(effects, ['unknown', 'committed', 'none', 'none', 'unknown', 'committed'])
      const revoked = createConsoleModule({ ...host, confirm: async () => controller.abort() })
      await assert.rejects(revoked.operations.start.run(input, call))
      assert.equal(calls.length, 4)
    }
  )

  test(name + ' maps commit paths under the binding and shares omitted patch budgets', async () => {
    const { ProjectChanges, projectCommitTime } = await load('ProjectChanges')
    const changes = new ProjectChanges()
    const receipt = {
      newRevisions: { a: '1' },
      oldRevisions: {},
      fileStats: { a: { additions: 1, deletions: 1 } },
    }
    changes.add(
      'r',
      'web/',
      ['a', '../b', 'C:/hidden', '/outside'],
      '--- a/a\n+++ b/a\n@@ -1 +1 @@\n-before\n+after\n',
      receipt
    )
    const [file] = changes.files.values()
    assert.equal(changes.files.size, 1)
    assert.equal(file.status, 'added')
    assert.match(file.patches[0], /b\/web\/a/)
    changes.add('r', 'web/', ['a'], '', {
      ...receipt,
      fileStats: { a: { additions: 4001, deletions: 0 } },
    })
    assert.equal(file.status, 'modified')
    assert.equal(file.patchOmitted, true)
    assert.equal(file.additions, 4002)
    assert.equal(file.patches.length, 0)
    assert.equal(
      projectCommitTime({
        body: JSON.stringify({ receipt: { lifecycle: { settledAt: '2026-01-01T00:00:00.000Z' } } }),
      }),
      Date.UTC(2026, 0, 1)
    )
  })

  test(name + ' invalidates all route facts on expiry even when refresh fails', async () => {
    const { CloudEndpointResolver } = await load('CloudRouting')
    let now = 1000
    let manifest = signedRoute(0, 2000)
    let response
    const make = () =>
      new CloudEndpointResolver({
        market: 'cn',
        embeddedBaseUrl: 'https://fallback.test/api',
        manifestUrls: ['https://route.test'],
        routingPublicKeySpki: keys.publicKey
          .export({ format: 'der', type: 'spki' })
          .toString('base64'),
        minimumRevision: 1,
        manifestStore: {
          load: async () => manifest,
          save: async () => assert.fail('untrusted route saved'),
        },
        now: () => new Date(now),
        refreshIntervalMs: 0,
        fetchImpl: async () =>
          response ? Response.json(response) : new Response(null, { status: 503 }),
      })
    const resolver = make()
    const [url] = await resolver.candidates()
    assert.equal(url, 'https://signed.test/api')
    resolver.markHealthy(url)
    assert.equal(resolver.expectedDataSourceId(url), 'db')
    assert.equal(resolver.currentWebsiteOrigin('https://velaros.cn'), 'https://velaros.cn:8433')
    now = 2000
    assert.equal(resolver.currentBaseUrl(), 'https://fallback.test/api')
    assert.equal(resolver.expectedDataSourceId(url), undefined)
    assert.equal(resolver.currentWebsiteOrigin('https://velaros.cn'), 'https://velaros.cn')
    assert.deepEqual(await resolver.candidates(), ['https://fallback.test/api'])
    response = signedRoute(0, 3000, 3)
    assert.deepEqual(await resolver.candidates(), ['https://fallback.test/api'])
    response = undefined
    manifest = signedRoute(4000, 3000)
    assert.deepEqual(await make().candidates(), ['https://fallback.test/api'])
  })

  test(name + ' validates nested projections before changing the transcript', async () => {
    const g = await load('ConversationGuards')
    const script = {
      id: 'conversation:script:r:t:1',
      kind: 'execute',
      runId: 'r',
      turnId: 't',
      language: 'python',
      status: 'succeeded',
      source: '1',
      sourceTruncated: false,
      processOutput: 'x'.repeat(6000),
      durationMs: 0,
      error: null,
      calls: [],
    }
    const agent = {
      id: 'conversation:agent:1',
      agentId: '1',
      anchorId: null,
      task: 'a',
      profile: 'worker',
      phase: 'executing',
      status: 'running',
      answer: '',
      error: null,
      startedAt: 1,
      updatedAt: 2,
    }
    const project = (payload) =>
      g.isConversationAgentProjection({
        ...agent,
        activity: [{ kind: 'conversation-script', payload }],
      })
    assert(project(script))
    for (const invalid of [
      { status: ['succeeded'] },
      { durationMs: undefined },
      { processOutput: script.processOutput + 'x' },
      {
        calls: [
          {
            moduleId: 'm',
            operation: 'op',
            status: 'succeeded',
            effect: 'none',
            input: 'x'.repeat(2001),
            inputTruncated: false,
            output: '',
            outputTruncated: false,
          },
        ],
      },
    ]) {
      assert(!project({ ...script, ...invalid }))
      assert(!g.isConversationScriptProjection({ ...script, ...invalid }))
    }
    const interaction = {
      id: 'x',
      runId: 'r',
      kind: 'capability',
      status: 'pending',
      message: 'ok',
      showDetails: true,
    }
    assert(g.isConversationInteractionProjection(interaction))
    assert(!g.isConversationInteractionProjection({ ...interaction, answer: { approved: 'yes' } }))
    assert(
      !g.isConversationInteractionProjection({
        ...interaction,
        fields: [{ id: 'x', label: 'x', kind: ['choice'] }],
      })
    )
    assert(!g.isConversationCommandOutputProjection({ id: '1', text: 'x'.repeat(2001) }))
  })

  test(name + ' recovers a rejected batch and refreshes children once per boundary', async () => {
    const { ConversationRunTraces } = await load('ConversationTraceQueue')
    const events = []
    const traces = new ConversationRunTraces(
      [{ pendingTurns: () => ['two', 'three'] }],
      async (id) => {
        events.push(id)
      },
      async (id, final) => {
        events.push([id, final])
        if (events.length === 2) throw Error('first batch failed')
      }
    )
    const first = traces.turn('one')
    const next = traces.turn('two')
    await assert.rejects(first, /first batch failed/)
    await next
    await traces.finish()
    assert.deepEqual(events, [
      'one',
      ['one', false],
      'one',
      'two',
      ['two', false],
      'two',
      'three',
      ['three', true],
    ])
  })

  test(name + ' retries only failed terminal threads without starving siblings', async () => {
    const { refreshAgentThreads } = await load('ConversationAgentTrace')
    const threads = ['a', 'b'].map((sessionId) => ({
      sessionId,
      after: 0,
      settled: false,
      turnId: 't',
      content: { status: 'completed' },
    }))
    const reads = []
    const refresh = () =>
      refreshAgentThreads(
        threads,
        async ({ sessionId }) => {
          reads.push(sessionId)
          if (reads.length === 1) throw Error('unavailable')
          return { turns: [], nextAfter: null }
        },
        () => {},
        () => {}
      )
    await assert.rejects(refresh(), /unavailable/)
    await refresh()
    assert.deepEqual(reads, ['a', 'b', 'a'])
  })

  test(name + ' hidden windows block downloads and release cancelled capacity', async () => {
    const { WebSearchPages, isWebSearchWindow } = await load('WebSearchPages')
    const session = Object.assign(new EventEmitter(), {
      setPermissionRequestHandler() {},
      setPermissionCheckHandler() {},
      getUserAgent: () => '',
      setUserAgent() {},
    })
    const windows = []
    class Window extends EventEmitter {
      constructor(options) {
        super()
        windows.push(this)
        assert.equal(options.webPreferences.nodeIntegration, false)
        assert(options.webPreferences.sandbox)
        this.webContents = {
          session,
          setAudioMuted() {},
          setWindowOpenHandler() {},
          loadURL: async () => {
            session.emit(
              'will-download',
              {
                preventDefault() {
                  blocked++
                },
              },
              { getMimeType: () => 'text/csv', getFilename: () => 'file.csv' },
              this.webContents
            )
            throw Object.assign(Error('download'), { errno: -2 })
          },
        }
      }
      isDestroyed() {
        return false
      }
      destroy() {
        this.emit('closed')
      }
    }
    let blocked = 0
    const pages = new WebSearchPages({
      BrowserWindow: Window,
      session: () => session,
      devTools: false,
    })
    const signal = new AbortController().signal
    const active = await Promise.all(Array.from({ length: 4 }, () => pages.openPage(signal)))
    const controller = new AbortController()
    const queued = pages.openPage(controller.signal)
    active.pop().close()
    controller.abort()
    await assert.rejects(queued)
    assert.equal(windows.length, 4)
    assert(windows.every(isWebSearchWindow))
    const last = await pages.openPage(signal)
    await assert.rejects(last.load('https://test.invalid/file', signal), { code: 'VALIDATION' })
    assert.equal(blocked, 1)
    assert.equal(session.listenerCount('will-download'), 1)
    for (const page of [...active, last]) page.close()
  })

  test(name + ' admits only this download and waits for its own native preparation', async () => {
    const { UpdateLifecycle } = await load('UpdateLifecycle')
    const native = new EventEmitter()
    const updater = new EventEmitter()
    const version = '2.0.0'
    let installed = 0
    Object.assign(updater, {
      setFeedURL() {},
      async checkForUpdates() {
        updater.emit('update-available', { version, files: [{ url: 'expected.zip' }] })
        return { isUpdateAvailable: true }
      },
      async downloadUpdate() {
        updater.emit('update-downloaded', { version: '1.0.1' })
        updater.emit('update-downloaded', { version, files: [{ url: 'wrong.zip' }] })
        assert.equal(service.getState().phase, 'downloading')
        updater.emit('update-downloaded', { version })
      },
      quitAndInstall() {
        installed++
      },
    })
    const service = new UpdateLifecycle({
      currentVersion: '1.0.0',
      isPackaged: true,
      platform: 'darwin',
      arch: 'arm64',
      updater,
      preferences: { channel: 'stable', automaticDownloads: false },
      createCancellation: () => ({ cancel() {} }),
      loadRelease: async () => ({
        catalog: {
          updatePolicy: 'optional',
          artifacts: [{ version, fileName: 'expected.zip', format: 'zip' }],
        },
      }),
      isCoreArtifact: () => false,
      createFeed: () => ({ listen: async () => 'http://localhost/', close: async () => {} }),
      onMacInstallReady: (listener) => {
        native.on('ready', listener)
        return () => native.off('ready', listener)
      },
    })
    try {
      updater.emit('update-downloaded', { version })
      assert.equal(service.getState().phase, 'idle')
      await service.checkForUpdates()
      updater.emit('update-downloaded', { version })
      assert.equal(service.getState().phase, 'available')
      assert.equal((await service.downloadUpdate()).phase, 'preparing')
      assert.throws(() => service.restartToUpdate())
      const [late] = native.listeners('ready')
      updater.emit('error', Error('retry'))
      await service.downloadUpdate()
      late()
      assert.equal(service.getState().phase, 'preparing')
      native.emit('ready')
      await service.restartToUpdate()
      await service.restartToUpdate()
      assert.equal(installed, 1)
    } finally {
      await service.dispose()
    }
    assert.equal(native.listenerCount('ready'), 0)
  })
}

for (const load of [desktop, ade])
  test(
    'session controls isolate failures, serialize deletion and keep the latest owner ' +
      (load === desktop ? 'desktop' : 'ade'),
    async () => {
      const { ConversationLifecycle } = await load('ConversationLifecycle')
      const lifecycle = new ConversationLifecycle()
      const gate = Promise.withResolvers()
      const order = []
      const rejected = assert.rejects(
        lifecycle.control('a', async () => {
          await gate.promise
          throw new Error('expected')
        }),
        /expected/
      )
      const next = lifecycle.control('a', async () => order.push('a'))
      await lifecycle.control('b', async () => order.push('b'))
      gate.resolve()
      await Promise.all([next, rejected, lifecycle.drain()])
      assert.deepEqual(order, ['b', 'a'])
      const run = () => ({ controller: new AbortController(), completed: Promise.resolve() })
      const old = run(),
        current = run(),
        other = run()
      lifecycle.begin('a', old)
      lifecycle.finish('a', old)
      lifecycle.begin('a', current)
      lifecycle.finish('a', old)
      lifecycle.begin('b', other)
      await lifecycle.cancelAll((key) => key === 'a')
      assert(current.controller.signal.aborted)
      assert(!other.controller.signal.aborted)
      lifecycle.finish('a', current)
      const first = lifecycle.remove('a', async () => order.push('delete'))
      const second = lifecycle.remove('a', async () => order.push('duplicate'))
      assert.throws(() => lifecycle.begin('a', run()))
      await Promise.all([first, second])
      assert.deepEqual(order, ['b', 'a', 'delete'])
      assert(!lifecycle.deleting('a'))
    }
  )

test('both hosts separate task tools from platform-specific installers', async () => {
  for (const load of [desktop, ade]) {
    const { environmentPackageManager, environmentTools, inspectEnvironment } =
      await load('EnvironmentManager')
    assert.equal(environmentPackageManager('win32'), 'winget')
    assert.equal(environmentPackageManager('darwin'), 'brew')
    assert.equal(environmentPackageManager('linux'), 'brew')
    assert.equal(environmentPackageManager('freebsd'), undefined)
    const tools = (await inspectEnvironment()).map(({ tool }) => tool)
    for (const name of ['brew', 'winget']) {
      assert.ok(environmentTools.includes(name))
      assert.ok(!tools.includes(name))
    }
    assert.ok(tools.includes('bash') && environmentTools.includes('bash'))
    assert.ok(tools.includes('jq') && tools.includes('python3') && tools.includes('rg'))
  }
})

test('both hosts expose identical preparation decisions and no shell command input', async () => {
  for (const load of [desktop, ade]) {
    const { EnvironmentManager, canonicalCommand } = await load('EnvironmentManager')
    assert.equal(canonicalCommand('Python.EXE'), 'python3')
    assert.equal(canonicalCommand('ripgrep'), 'rg')
    const control = new AbortController(),
      events = []
    const manager = new EnvironmentManager({
      model: false,
      allowed: () => false,
      approve: async () => assert.fail('unexpected approval'),
      language: 'en',
      signal: control.signal,
      record: (e) => events.push(e),
    })
    const prepare = () => manager.prepare('velaros-missing-tool-test', 'purpose', control.signal)
    const [one, two] = await Promise.all([prepare(), prepare()])
    assert.deepEqual(one, two)
    assert.equal(one.status, 'unavailable')
    assert.equal(events.length, 1)
    assert.equal(events[0].tool, 'other')
    assert(!JSON.stringify(events).includes('purpose'))
    await assert.rejects(manager.prepare('rg; echo hi', 'check', control.signal), {
      code: 'VALIDATION',
    })
    control.abort()
    await assert.rejects(prepare(), { name: 'AbortError' })
  }
})

for (const [name, load] of [
  ['Desktop', desktop],
  ['ADE', ade],
]) {
  test(
    name + ' binds each turn purpose without sharing learned limits or changing the work model',
    async () => {
      const { ConversationModelPool } = await load('ConversationModelDriver')
      const { ConversationContextCapacity } = await load('ConversationContextCapacity')
      const pool = new ConversationModelPool()
      const seen = []
      const resolved = {
        providerId: 'velar-dev',
        model: 'velar-dev/example',
        modelRequestOptions: { runtimeContext: { trace: 'fixture' } },
        provider: (model, options) => {
          seen.push([model, options.purpose, options.runtimeContext])
          return { specificationVersion: 'v3', provider: 'fixture', modelId: model }
        },
      }
      const drivers = ['work', 'decision', 'auxiliary', 'work'].map((purpose) =>
        pool.bind(resolved, 'session', new ConversationContextCapacity(128000), purpose)
      )
      assert.deepEqual(
        seen,
        [undefined, 'decision', 'auxiliary', undefined].map((p) => [
          resolved.model,
          p,
          { trace: 'fixture', sessionId: 'session' },
        ])
      )
      assert(drivers.every((d) => d.id === resolved.model))
      assert.equal(new Set(drivers.map((d) => d.limits)).size, 4)
      assert.deepEqual(resolved.modelRequestOptions, { runtimeContext: { trace: 'fixture' } })
    }
  )
  test(
    name + ' keeps serial follow-ups across unfinished briefs without replaying permissions',
    async (t) => {
      const { TaskScheduler } = await load('TaskScheduler')
      const product = name === 'Desktop' ? 'desktop' : 'ade'
      const root = join(import.meta.dirname, product, 'routing')
      await mkdir(root)
      const entry = join(root, 'entry.mjs')
      await writeFile(entry, "export { createSessionTaskHistory } from '@velaros-ai/velaros'")
      const { createSessionTaskHistory } = await import(pathToFileURL(entry).href)
      const history = createSessionTaskHistory()
      t.after(() => history.close())
      const signal = new AbortController().signal
      const metrics = []
      const snapshots = [],
        samples = [],
        calls = []
      const rows = [
        ['生成报告', '方案一预览，方案二用 Python 统计销售额', { relation: 'new' }],
        ['选择第二个', '已统计', { relation: 'continue', turn: 0, tools: ['python3'] }],
        ['金额保留两位', '已修改', { relation: 'supplement' }],
        ['改成三位', '已修改', { relation: 'correction', replace: 0 }],
        [
          '你好',
          '你好',
          { action: 'answer', relation: 'independent', content: 'Hello! How can I help?' },
        ],
        ['改导航', '已更新', { relation: 'new' }],
        ['回到销售报告', '继续处理', { relation: 'resume', topic: 1 }],
        [
          '改为四位',
          '开头' + '引'.repeat(1500) + '结尾',
          { relation: 'correction', turn: 98, replace: 99, tools: ['python3'] },
        ],
        ['上次修改是什么', '四位', { relation: 'followup', turn: 5 }],
      ]
      for (const [i, [task, answer, choice]] of rows.entries()) {
        const run = history.begin({
          directory: root,
          ledgerDirectory: root,
          taskId: 'same',
          sessionId: 'fixture',
          inputId: String(i),
          text: task,
          language: 'zh',
          routingScope: 'owner',
          model: async () => {
            throw Error('pending brief')
          },
          authorized: () => true,
          suggestions: false,
        })
        const scheduler = new TaskScheduler({
          root,
          task,
          language: 'zh',
          canAnswer: true,
          signal,
          brief: () => run,
          allowed: () => false,
          approve: async () => assert.fail('unexpected approval'),
          record: (e) => metrics.push(e),
          evaluate: (s) => samples.push(s),
          model: async () => ({
            id: 'fixture',
            limits: { contextTokens: 32768, inputTokens: 24000, outputTokens: 1024 },
            estimate: async () => ({ tokens: 640, precision: 'exact', basis: 'fixture' }),
            async *stream(req) {
              calls.push(i)
              assert.equal(req.cacheKey, 'task-decision-v3-zh')
              assert.equal(req.instructions.includes(rows[0][0]), false)
              snapshots.push(JSON.parse(req.compiledPrompt))
              yield { type: 'text', text: JSON.stringify({ action: 'delegate', ...choice }) }
              yield { type: 'usage', inputTokens: 640, outputTokens: 18, cacheReadTokens: 320 }
              yield { type: 'finish', reason: 'stop' }
            },
          }),
        })
        const guidance = await scheduler.workflow({ audience: 'main' }, signal)
        if (i === 1) assert.match(JSON.stringify(guidance), /方案二用 Python/)
        if (i === 8) {
          assert.match(guidance[0].guidance, /开头.*结尾/)
          assert.ok(JSON.stringify(guidance).length < 3000)
        }
        if (i === 6) {
          assert.match(JSON.stringify(guidance), /改成三位/)
          assert.doesNotMatch(JSON.stringify(guidance), /金额保留两位|改导航/)
        }
        await run.finish('completed', answer)
      }
      assert.deepEqual(
        calls,
        rows.map((_, i) => i)
      )
      for (let i = 1; i <= 6; i++) {
        const before = JSON.stringify(snapshots[i - 1]).split('],"topics":')[0]
        assert(JSON.stringify(snapshots[i]).startsWith(before))
      }
      assert.equal(snapshots[1].turns[0].assistant, rows[0][1])
      assert.equal(snapshots[4].canAnswer, true)
      assert.equal(snapshots[5].canAnswer, true)
      assert.equal(snapshots[5].topics[0].goal, '生成报告')
      assert.deepEqual(
        snapshots[6].topics.map((t) => t.goal),
        ['改导航', '生成报告']
      )
      assert.equal(snapshots[6].turns.length, 6)
      assert.equal(samples[1].selectedTurn, 0)
      assert.equal(samples[6].selectedTopic, 1)
      assert.equal(samples[7].action, 'delegate')
      assert.equal(samples[7].selectedTurn, undefined)
      assert.equal(samples[7].relation, 'correction')
      assert.equal(samples[6].cacheReadTokens, 320)
      assert.equal(metrics.filter((e) => e.counter === 'cache.hits').length, rows.length)
      assert.equal(metrics.filter((e) => e.measure === 'cache.readTokens').length, rows.length)
      assert.doesNotMatch(JSON.stringify(metrics), /报告|方案|销售|导航|fixture/)
      assert.doesNotMatch(JSON.stringify(samples), /报告|方案|销售|导航|fixture/)
    }
  )
  test(name + ' accounts for a shared review once without serializing review content', async () => {
    const { reviewMetrics } = await load('TaskScheduler')
    const metrics = []
    const report = reviewMetrics((event) => metrics.push(event))
    report({
      adopted: true,
      durationMs: 32,
      suggestions: 0,
      usage: { inputTokens: 90, outputTokens: 10, cacheReadTokens: 50 },
      skill: 'private',
    })
    report('memorySaved')
    assert.equal(metrics.filter((e) => e.counter === 'task.reviewAdopted').length, 1)
    assert.equal(metrics.filter((e) => e.counter === 'task.reviewMemorySaved').length, 1)
    assert.deepEqual(
      metrics.filter((e) => e.measure === 'task.auxTokens'),
      [{ measure: 'task.auxTokens', value: 100 }]
    )
    assert.equal(metrics.find((e) => e.measure === 'cache.readTokens').value, 50)
    assert.equal(metrics.find((e) => e.measure === 'task.suggestions').value, 0)
    assert.doesNotMatch(JSON.stringify(metrics), /private/)
  })
  test(name + ' applies a reviewed skill only once and rechecks approval', async () => {
    const { prepareSkillCapture } = await load('SkillCapture')
    let allowed = true,
      approvals = 0
    const options = {
      root: 'unused',
      language: 'en',
      allowed: () => allowed,
      existing: async () => [],
      actions: [
        { operation: 'exec', status: 'succeeded' },
        { operation: 'exec', status: 'succeeded' },
      ],
      approve: async () => {
        approvals++
        allowed = false
        return true
      },
    }
    assert.equal(prepareSkillCapture({ ...options, actions: [] }), undefined)
    const capture = prepareSkillCapture(options)
    const signal = new AbortController().signal
    assert.deepEqual((await capture.evidence(signal)).actions, options.actions)
    const draft = {
      save: true,
      slug: 'release',
      name: 'Release',
      description: 'Check release',
      reason: 'Reusable workflow',
      steps: ['Build package', 'Check version'],
      verify: 'Check checksum',
    }
    assert.equal(
      await prepareSkillCapture(options).apply({ ...draft, slug: '../escape' }, signal),
      'skipped'
    )
    assert.equal(approvals, 0)
    assert.equal(await capture.apply(draft, signal), 'skipped')
    allowed = true
    assert.equal(await capture.apply(draft, signal), 'skipped')
    assert.equal(approvals, 1)
  })
  test(name + ' gates only work while an opening decision is in flight', async () => {
    const { TaskScheduler } = await load('TaskScheduler')
    const { signal } = new AbortController()
    const gate = Promise.withResolvers(),
      entered = Promise.withResolvers(),
      events = []
    const fixture = {
      id: 'fixture',
      limits: { contextTokens: 32768, inputTokens: 24000, outputTokens: 1024 },
      estimate: async () => ({ tokens: 90, precision: 'exact', basis: 'test' }),
    }
    const scheduler = new TaskScheduler({
      task: 'fixture',
      root: import.meta.dirname,
      signal,
      language: 'en',
      allowed: () => false,
      onActivity: (phase) => events.push(phase),
      model: async () => ({
        ...fixture,
        async *stream() {
          entered.resolve()
          await gate.promise
          yield { type: 'text', text: '{"action":"continue"}' }
          yield { type: 'finish', reason: 'stop' }
        },
      }),
    })
    const driver = scheduler.driver({
      ...fixture,
      async *stream(request) {
        events.push(request.mode)
        yield { type: 'finish', reason: 'stop' }
      },
    })
    const run = async (mode) =>
      Array.fromAsync(driver.stream({ mode, response: { type: 'text' } }, signal))
    const preparing = scheduler.workflow({ audience: 'main' }, signal)
    await entered.promise
    const main = run('work')
    await run('maintenance')
    assert.deepEqual(events, ['orient', 'maintenance'])
    gate.resolve()
    await Promise.all([main, preparing])
    assert.deepEqual(events, ['orient', 'maintenance', null, 'work'])
  })
  test(name + ' renders one English location without duplicate call metadata', async () => {
    const { ConversationScriptBoard } = await load('ConversationScripts')
    const events = []
    const board = new ConversationScriptBoard((e) => events.push(e))
    board.trace({
      runId: 'r',
      turnId: 't',
      invocations: [],
      observation: {},
      executions: [
        {
          position: 0,
          executionId: 'exec',
          source: 'task()',
          status: 'failed',
          failure: {
            code: 'SCRIPT_CHECK',
            line: 12,
            message: 'column 144: Unknown field. (call example, effect read)',
          },
        },
      ],
    })
    assert.equal(events.at(-1).error, 'Line 12, column 144: Unknown field.')
  })
  test(name + ' keeps prepared tool hints independent of the Node command runner', async (t) => {
    const { TaskScheduler } = await load('TaskScheduler')
    const { EnvironmentManager } = await load('EnvironmentManager')
    const signal = new AbortController().signal
    const paths = {
      rg: join(import.meta.dirname, 'rg'),
      python3: join(import.meta.dirname, 'python3'),
    }
    t.mock.method(EnvironmentManager.prototype, 'prepare', async (tool) => ({
      status: 'available',
      executable: paths[tool],
    }))
    const scheduler = new TaskScheduler({
      root: import.meta.dirname,
      signal,
      task: 'Inspect project files',
      language: 'en',
      allowed: (tool) => Object.hasOwn(paths, tool),
      approve: async () => assert.fail('unexpected installation'),
      model: async () => ({
        id: 'fixture',
        limits: { contextTokens: 32768, inputTokens: 24000, outputTokens: 1024 },
        estimate: async () => ({ tokens: 640, precision: 'exact', basis: 'fixture' }),
        async *stream() {
          yield {
            type: 'text',
            text: JSON.stringify({ action: 'delegate', tools: Object.keys(paths) }),
          }
          yield { type: 'finish', reason: 'stop' }
        },
      }),
    })
    const routes = await scheduler.workflow({ audience: 'main' }, signal)
    const ready = routes.find((route) => route.id === 'ready')
    assert.deepEqual(JSON.parse(scheduler.environment().preparedTools), paths)
    assert.match(ready.guidance, /rg.*exit code 1 means no matches/)
    assert.match(ready.guidance, /"-I","-c"/)
    assert.doesNotMatch(ready.guidance, /node:child_process|execFile|execa/)
  })
  test(name + ' checks task revisions locally without waking the auxiliary model', async () => {
    const { TaskScheduler } = await load('TaskScheduler')
    const signal = new AbortController().signal
    let calls = 0,
      allowed = true
    const review = {
      confirmed: ['current value'],
      revoked: ['old value'],
      criteria: ['write report'],
      gaps: ['missing evidence'],
    }
    const scheduler = new TaskScheduler({
      root: process.cwd(),
      signal,
      task: 'Continue',
      language: 'en',
      allowed: () => false,
      approve: async () => false,
      model: async () => {
        calls++
        throw Error('unexpected model call')
      },
      brief: () => ({
        routingContext: async () => ({
          tasks: allowed ? [{ goal: 'report', updates: ['raw update'], review }] : [],
          turns: [{ user: 'private conversation', assistant: 'private answer' }],
          recent: [],
        }),
      }),
    })
    const attach = (metadata) =>
      scheduler.attachSession(
        { selectSnapshot: async () => ({ records: [{}], metadata }) },
        'scope'
      )
    const route = async () => JSON.stringify(await scheduler.workflow({ audience: 'main' }, signal))
    await attach({ task: { status: 'completed' } })
    assert.doesNotMatch(await route(), /current value|old value/)
    await attach({ task: { status: 'context-blocked' } })
    assert.match(await route(), /current value/)
    await attach({ task: { status: 'completed' }, inputSummaries: [{}] })
    const state = await route()
    for (const phrase of Object.values(review).flat()) assert.ok(state.includes(phrase))
    assert.doesNotMatch(state, /private conversation|raw update|private answer/)
    review.gaps = []
    assert.doesNotMatch(await route(), /write report|missing evidence/)
    assert.deepEqual(await scheduler.workflow({ audience: 'worker' }, signal), [])
    allowed = false
    assert.doesNotMatch(await route(), /current value|old value/)
    assert.equal(calls, 0)
  })
  test(
    name + ' skips preflight on reopen, fork and missing metadata but retains repair',
    async () => {
      const { TaskScheduler } = await load('TaskScheduler')
      for (const state of [
        'fresh',
        'reopen',
        'fork',
        'unreadable',
        'files',
        'goal',
        'ongoing',
        'paused',
        'failed',
      ]) {
        let calls = 0,
          queries = 0,
          lookups = 0
        const signal = new AbortController().signal
        const scheduler = new TaskScheduler({
          root: import.meta.dirname,
          signal,
          task: 'hello',
          language: 'en',
          canAnswer: true,
          allowed: () => false,
          approve: async () => false,
          context: async () => {
            lookups++
            return {}
          },
          model: async () => {
            calls++
            throw Error('fixture')
          },
        })
        await scheduler.attachSession(
          {
            async selectSnapshot(id, query) {
              queries++
              assert.equal(id, 'scope')
              assert.deepEqual(query, [{ kind: 'user', latest: true }])
              if (state === 'unreadable') throw Error('unavailable')
              return {
                records: state === 'fresh' ? [] : [{}],
                metadata: { task: { status: state === 'failed' ? 'failed' : 'completed' } },
              }
            },
          },
          'scope',
          {
            inherited: state === 'fork',
            files: ['files', 'failed'].includes(state),
            goal: ['goal', 'ongoing', 'paused'].includes(state),
            getGoal: async () => ({
              status: state === 'ongoing' ? 'active' : state === 'paused' ? 'paused' : 'complete',
            }),
          }
        )
        for (let i = 0; i < 3; i++) await scheduler.workflow({ audience: 'main' }, signal)
        assert.equal(queries, Number(state !== 'fork'))
        assert.equal(lookups, Number(['fresh', 'goal', 'files'].includes(state)))
        assert.equal(calls, Number(['fresh', 'goal', 'files'].includes(state)))
        if (state === 'reopen') {
          const routes = await scheduler.workflow({ audience: 'main' }, signal)
          assert.equal(routes[0]?.id, 'continuity')
          assert.deepEqual(await scheduler.workflow({ audience: 'worker' }, signal), [])
          const read = scheduler.bind({
            execute: async () => ({ exitCode: 0, stdout: 'import pandas', stderr: '' }),
          })
          await read.execute({ source: 'private' }, () => {}, signal)
          await scheduler.workflow({ audience: 'main' }, signal)
          assert.equal(calls, 0)
          const node = scheduler.bind({
            execute: async () => ({ exitCode: 1, stderr: 'spawn rg ENOENT', stdout: '' }),
          })
          await node.execute({ source: 'private' }, () => {}, signal)
          await scheduler.workflow({ audience: 'main' }, signal)
          assert.equal(calls, 1)
        }
      }
    }
  )
  test(
    name +
      ' uses a short opening contract and keeps full context for a new task in an existing session',
    async () => {
      const { TaskScheduler } = await load('TaskScheduler')
      const prompts = []
      const decisions = []
      let reads = 0
      for (const fresh of [true, false]) {
        const signal = new AbortController().signal
        const scheduler = new TaskScheduler({
          root: import.meta.dirname,
          task: 'Analyze bills without installing tools. Do not install anything.',
          evaluate: (sample) => decisions.push(sample),
          language: 'en',
          canAnswer: true,
          signal,
          allowed: () => false,
          approve: async () => false,
          brief: () => ({
            routingContext: async () => {
              reads++
              return { turns: [{ user: 'old', assistant: 'value' }], tasks: [], recent: [] }
            },
            recordRelation: () => {},
          }),
          model: async () => ({
            id: 'fixture',
            limits: { contextTokens: 32768, inputTokens: 24000, outputTokens: 1024 },
            estimate: async () => ({ tokens: 640, precision: 'exact', basis: 'fixture' }),
            async *stream(req) {
              prompts.push([req.instructions, JSON.parse(req.compiledPrompt)])
              yield { type: 'text', text: '{}' }
              yield { type: 'finish', reason: 'stop' }
            },
          }),
        })
        await scheduler.attachSession(
          {
            selectSnapshot: async () => ({
              records: fresh ? [] : [{}],
              metadata: { task: { status: 'completed' } },
            }),
          },
          'test',
          { files: true }
        )
        await scheduler.workflow({ audience: 'main' }, signal)
      }
      assert.equal(reads, 1)
      assert.deepEqual(
        decisions.map((d) => d.action),
        ['delegate', 'fallback']
      )
      assert.equal(decisions[0].relation, 'new')
      assert.equal(prompts[0][1].local, undefined)
      assert.equal(prompts[0][1].permittedLibraries, undefined)
      assert.equal(prompts.length, 2)
      assert.ok(prompts[0][0].length < prompts[1][0].length)
      assert.deepEqual(prompts[0][1].turns, [])
      assert.equal(prompts[1][1].turns[0].user, 'old')
      assert.ok(prompts.every(([, data]) => data.canAnswer === false))
    }
  )
  for (const mode of ['direct', 'inspect', 'repeat', 'revoked', 'limit']) {
    test(name + ' opening query batches and incremental prefix ' + mode, async () => {
      const { TaskScheduler } = await load('TaskScheduler')
      const signal = new AbortController().signal
      let authorized = true
      const requests = [],
        lookups = [],
        activities = [],
        samples = []
      const scheduler = new TaskScheduler({
        root: import.meta.dirname,
        language: 'zh',
        signal,
        task: '归档去年的图片',
        allowRecall: () => authorized,
        allowed: () => false,
        approve: async () => false,
        onActivity: (a) => activities.push(a),
        evaluate: (s) => samples.push(s),
        model: async () => ({
          id: 'fixture',
          limits: { contextTokens: 8192, inputTokens: 6000, outputTokens: 1024 },
          estimate: async () => ({ tokens: 500, precision: 'exact', basis: 'fixture' }),
          async *stream(req) {
            requests.push(req)
            const n = requests.length
            const plan =
              mode === 'direct' || (mode === 'inspect' && n === 3)
                ? {
                    action: 'delegate',
                    memoryQueries: ['照片', '相册', '照片'],
                    skills: [0],
                    tools: ['node'],
                  }
                : { action: 'search', queries: [mode === 'repeat' ? '相册' : '相册' + n] }
            yield { type: 'text', text: JSON.stringify(plan) }
            yield {
              type: 'usage',
              inputTokens: 100,
              outputTokens: 10,
              cacheReadTokens: n > 1 ? 80 : 0,
            }
            yield { type: 'finish', reason: 'stop' }
          },
        }),
      })
      await scheduler.attachSession({ selectSnapshot: async () => ({ records: [] }) }, 'fresh')
      assert.equal(
        scheduler.offerRecall(async (queries, signal, kind) => {
          signal.throwIfAborted()
          lookups.push([queries, kind])
          if (mode === 'revoked') authorized = false
          return [{ scope: 'user', text: '照片按年份分组' }]
        }),
        true
      )
      const run = () => scheduler.workflow({ audience: 'main' }, signal)
      await Promise.all([run(), run()])
      await run()
      assert.deepEqual(activities, ['orient', null])
      assert.equal(
        requests.length,
        { direct: 1, inspect: 3, repeat: 2, revoked: 1, limit: 4 }[mode]
      )
      assert.equal(samples[0].inputTokens, requests.length * 100)
      assert.equal(samples[0].cacheReadTokens, (requests.length - 1) * 80)
      assert.doesNotMatch(requests[0].compiledPrompt, /照片按年份分组/)
      for (let i = 1; i < requests.length; i++) {
        const previous = requests[i - 1],
          next = requests[i]
        assert.equal(next.cacheKey, previous.cacheKey)
        assert.equal(next.instructions, previous.instructions)
        assert.deepEqual(next.history.slice(0, -2), previous.history)
        assert.equal(next.history.at(-2).content, previous.compiledPrompt)
        assert.equal(JSON.parse(next.history.at(-1).content).action, 'search')
        assert.equal(JSON.parse(next.compiledPrompt).task, undefined)
        assert.equal(JSON.parse(next.compiledPrompt).matches[0].text, '照片按年份分组')
      }
      assert.deepEqual(
        lookups.filter((row) => row[1] === 'deliver'),
        ['direct', 'inspect'].includes(mode) ? [[['照片', '相册'], 'deliver']] : []
      )
      assert.equal(
        scheduler.offerRecall(async () => []),
        false
      )
    })
  }
  test(name + ' trims optional context locally before making one dispatch', async () => {
    const { TaskScheduler } = await load('TaskScheduler')
    const signal = new AbortController().signal
    const task = '保留这条完整请求'
    let estimates = 0
    const sent = []
    const scheduler = new TaskScheduler({
      root: import.meta.dirname,
      language: 'zh',
      signal,
      task,
      allowed: () => false,
      approve: async () => false,
      brief: () => ({
        routingContext: async () => ({
          recent: [],
          tasks: [],
          turns: Array.from({ length: 6 }, () => ({
            user: '中'.repeat(500),
            assistant: '文'.repeat(500),
          })),
        }),
      }),
      model: async () => ({
        id: 'fixture',
        limits: { contextTokens: 8192, inputTokens: 6000, outputTokens: 1024 },
        estimate: async (req) => {
          estimates++
          return {
            tokens: req.compiledPrompt.length > 1500 ? 12000 : 800,
            precision: 'exact',
            basis: 'fixture',
          }
        },
        async *stream(req) {
          sent.push(JSON.parse(req.compiledPrompt))
          yield { type: 'text', text: '{"action":"delegate"}' }
          yield { type: 'finish', reason: 'stop' }
        },
      }),
    })
    await scheduler.workflow({ audience: 'main' }, signal)
    assert(estimates > 1)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].task, task)
    assert(sent[0].turns.length < 6)
  })
  test(name + ' waits for preflight until the turn or session cancels it', async (t) => {
    const { TaskScheduler } = await load('TaskScheduler')
    for (const cancel of ['turn', 'session']) {
      const session = new AbortController()
      const turn = new AbortController()
      const events = [],
        activities = [],
        calls = []
      const late = Promise.withResolvers()
      const entered = Promise.withResolvers()
      const timer = t.mock.method(AbortSignal, 'timeout')
      const scheduler = new TaskScheduler({
        root: import.meta.dirname,
        task: 'fixture',
        language: 'en',
        signal: session.signal,
        context: async (signal) => {
          entered.resolve(signal)
          return late.promise
        },
        onActivity: (activity) => activities.push(activity),
        record: (e) => events.push(e),
        model: async () => {
          calls.push('dispatch')
          throw Error('late dispatch')
        },
        allowed: () => true,
        approve: async () => {
          calls.push('approve')
          return false
        },
      })
      const running = scheduler.workflow({ audience: 'main' }, turn.signal)
      const pending = await entered.promise
      assert.equal(timer.mock.callCount(), 0)
      timer.mock.restore()
      assert.deepEqual(activities, ['orient'])
      const controller = cancel === 'turn' ? turn : session
      controller.abort(new Error('cancelled'))
      await assert.rejects(running, /cancelled/)
      assert.equal(pending.aborted, true)
      late.resolve({})
      await new Promise((resolve) => setImmediate(resolve))
      assert.deepEqual(activities, ['orient', null])
      assert.deepEqual(calls, [])
      assert.deepEqual(
        events.map((e) => e.measure),
        ['task.decisionMs']
      )
    }
  })
  test(
    name + ' makes a single serial routing decision and cannot execute auxiliary output',
    async () => {
      const { TaskScheduler } = await load('TaskScheduler')
      for (const action of [
        'greet',
        'context-bound',
        'legacy',
        'dependent',
        'clarify',
        'delegate',
        'continue',
        'broken',
        'forbidden',
        'disabled',
      ]) {
        const controller = new AbortController()
        const { signal } = controller
        const calls = [],
          events = []
        const fixture = {
          id: 'fixture',
          limits: { contextTokens: 32768, inputTokens: 24000, outputTokens: 1024 },
          estimate: async () => ({ tokens: 600, precision: 'exact', basis: 'fixture' }),
        }
        const activities = [],
          receipts = []
        const scheduler = new TaskScheduler({
          root: import.meta.dirname,
          task: action === 'greet' ? 'Howdy there!' : 'fixture',
          onActivity: (activity) => activities.push(activity),
          brief: () => ({
            recordAuxiliary: async (receipt) => receipts.push(receipt),
            routingContext: async () => ({
              turns: [],
              tasks: [],
              recent: ['previous result', 'unrelated result'],
            }),
            recordRelation: () => {},
          }),
          context: async () => ({
            skills: [{ id: 'chosen', description: 'Release workflow' }],
          }),
          signal,
          language: 'en',
          canAnswer: action !== 'forbidden',
          allowed: () => false,
          approve: async () => assert.fail('unexpected installation'),
          record: (e) => events.push(e),
          model:
            action === 'disabled'
              ? false
              : async (_, purpose) => ({
                  ...fixture,
                  async *stream() {
                    assert.equal(purpose, 'decision')
                    assert.equal(activities.at(-1), calls.length ? 'checking-tools' : 'orient')
                    calls.push('auxiliary')
                    yield { type: 'usage', inputTokens: 123, outputTokens: 17, cacheReadTokens: 40 }
                    const result = ['forbidden', 'greet', 'context-bound'].includes(action)
                      ? {
                          action: 'answer',
                          relation: 'independent',
                          content: 'Hello! How can I help?',
                        }
                      : action === 'dependent'
                        ? { action: 'answer', relation: 'followup', content: 'old value' }
                        : action === 'legacy'
                          ? { action: 'answer', content: '42' }
                          : action === 'broken'
                            ? {
                                action: 'answer',
                                relation: 'independent',
                                content: '@@s123 execute',
                              }
                            : action === 'clarify'
                              ? { action, question: 'which?' }
                              : action === 'delegate'
                                ? { action, skills: [0, 0, 8], context: [0, 9] }
                                : { action }
                    yield { type: 'text', text: JSON.stringify(result) }
                    yield { type: 'finish', reason: 'stop' }
                  },
                }),
        })
        const driver = scheduler.driver({
          ...fixture,
          async *stream() {
            calls.push('main')
            yield { type: 'finish', reason: 'stop' }
          },
        })
        await scheduler.workflow({ audience: 'worker' }, signal)
        assert.equal(calls.length, 0)
        await Promise.all(
          [1, 2].map(() =>
            scheduler.workflow(
              { audience: 'main', requiresMain: action === 'context-bound' },
              signal
            )
          )
        )
        assert.deepEqual(activities, action === 'disabled' ? [] : ['orient', null])
        assert.equal(receipts.length, action === 'disabled' ? 0 : 1)
        if (receipts.length) {
          assert.equal(receipts[0].purpose, 'task-decision')
          assert.equal(receipts[0].usage.cacheReadTokens, 40)
          assert.equal(receipts[0].finishReason, 'stop')
          assert.doesNotMatch(JSON.stringify(receipts), /Howdy|previous result|old value/)
        }
        if (action === 'delegate') {
          const guidance = JSON.stringify(await scheduler.workflow({ audience: 'main' }, signal))
          assert.match(guidance, /previous result/)
          assert.match(guidance, /chosen/)
          assert.doesNotMatch(guidance, /unrelated result/)
          assert.equal(events.filter((e) => e.counter === 'task.selectedSkill').length, 1)
          assert.deepEqual(await scheduler.workflow({ audience: 'worker' }, signal), [])
          for (const result of [
            { exitCode: 0, stderr: '', stdout: 'import pandas as pd\nfrom numpy import mean' },
            { exitCode: 1, stderr: 'spawn democli EACCES', stdout: '' },
            { exitCode: null, stderr: 'spawn democli ENOENT', stdout: '' },
            { exitCode: 1, stderr: 'spawn democli ENOENT', stdout: '', timedOut: true },
          ]) {
            const command = scheduler.bind({ execute: async () => result })
            await command.execute({ source: 'private' }, () => {}, signal)
            await scheduler.workflow({ audience: 'main' }, signal)
            assert.equal(calls.length, 1)
          }
          const bound = scheduler.bind({
            execute: async () => ({ exitCode: 1, stderr: 'spawn democli ENOENT', stdout: '' }),
          })
          const second = scheduler.bind({
            execute: async () => ({ exitCode: 1, stderr: 'spawn anothercli ENOENT', stdout: '' }),
          })
          for (let i = 0; i < 2; i++) {
            await second.execute({ source: 'private' }, () => {}, signal)
            await bound.execute({ source: 'private' }, () => {}, signal)
            await scheduler.workflow({ audience: 'main' }, signal)
          }
          assert.equal(events.filter((e) => e.counter === 'task.repair').length, 1)
          assert.deepEqual(activities, ['orient', null, 'checking-tools', null])
          assert.equal(calls.length, 2)
          assert.deepEqual(
            receipts.map((r) => r.purpose),
            ['task-decision', 'task-repair']
          )
          calls.pop()
        }
        const deltas = []
        for await (const item of driver.stream(
          { mode: 'work', response: { type: 'tools', tools: [{ name: 'done' }] } },
          signal
        ))
          deltas.push(item)
        if (action === 'greet') {
          assert.deepEqual(calls, ['auxiliary'])
          assert.equal(deltas[0].value.name, 'done')
          assert.equal(deltas[0].value.input.message, 'Hello! How can I help?')
        } else assert.deepEqual(calls, action === 'disabled' ? ['main'] : ['auxiliary', 'main'])
        assert(!JSON.stringify(events).includes('fixture'))
      }
    }
  )
}
