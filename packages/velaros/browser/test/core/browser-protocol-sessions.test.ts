// 用途：钉住模型那条 CDP 会话在运行时这一侧的账：第一次用到才连、同时来的只连一次；事件序号只增、按方法与域筛、
// 游标之后才交；缓冲只为守住内存、挤掉的记条数；被拦下没人放行的请求到点由宿主放行并记一条事件；通道断了下次重连。
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { describe, setSystemTime, test } from 'bun:test'

import { BrowserProtocolLimits } from '../../contract/constants.js'
import type { BrowserPageDriver, BrowserProtocolChannel } from '../../contract/requires.js'
import { ElectronBrowserRuntime } from '../../impl/electron/ElectronBrowserRuntime.js'
import { BrowserProtocolSessions } from '../../impl/session/BrowserProtocolSessions.js'
import { type BrowserTargetRefStore } from '../../impl/session/BrowserTargetRefStore.js'

/** 一条假的通道：记下发出去的命令，能手动推事件、手动断开。 */
function createChannel() {
  const sent: Array<{ method: string; params: unknown; sessionId: Optional<string> }> = []
  const eventListeners = new Set<
    (method: string, params: unknown, sessionId: Optional<string>) => void
  >()
  const closeListeners = new Set<() => void>()
  let closed = 0
  const channel: BrowserProtocolChannel = {
    send: async (method, params, sessionId) => {
      sent.push({ method, params, sessionId })
      return { ok: method }
    },
    onEvent: (listener) => {
      eventListeners.add(listener)
      return () => eventListeners.delete(listener)
    },
    onClose: (listener) => {
      closeListeners.add(listener)
      return () => closeListeners.delete(listener)
    },
    close: async () => {
      closed += 1
    },
  }
  return {
    channel,
    sent,
    emit: (method: string, params: unknown, sessionId?: string) =>
      eventListeners.forEach((listener) => listener(method, params, sessionId)),
    drop: () => closeListeners.forEach((listener) => listener()),
    closedTimes: () => closed,
  }
}

void describe('模型的 CDP 会话', () => {
  void test('第一次用到才连，同时来的两次只连一次；命令原样转发', async () => {
    const sessions = new BrowserProtocolSessions()
    const fake = createChannel()
    let opened = 0
    const open = async () => {
      opened += 1
      return fake.channel
    }
    const [result] = await Promise.all([
      sessions.send('s1', open, { method: 'DOM.getDocument', params: { depth: 1 } }),
      sessions.read('s1', open, {}),
    ])
    assert.equal(opened, 1)
    assert.deepEqual(result, { ok: 'DOM.getDocument' })
    assert.deepEqual(fake.sent, [
      { method: 'DOM.getDocument', params: { depth: 1 }, sessionId: undefined },
    ])
    await sessions.dispose()
  })

  void test('事件序号只增，按完整方法名或域前缀筛，只交游标之后的', async () => {
    const sessions = new BrowserProtocolSessions()
    const fake = createChannel()
    const open = async () => fake.channel
    await sessions.read('s1', open, {})
    fake.emit('Network.requestWillBeSent', { requestId: 'r1' })
    fake.emit('Page.loadEventFired', {})
    fake.emit('Network.responseReceived', { requestId: 'r1' }, 'child-1')
    const all = await sessions.read('s1', open, {})
    assert.deepEqual(
      all.events.map((event) => event.method),
      ['Network.requestWillBeSent', 'Page.loadEventFired', 'Network.responseReceived']
    )
    assert.equal(all.last, all.events.at(-1)!.seq)
    assert.equal(all.events.at(-1)!.session, 'child-1')
    const network = await sessions.read('s1', open, { method: 'Network.' })
    assert.equal(network.events.length, 2)
    const after = await sessions.read('s1', open, {
      method: 'Network.responseReceived',
      after: all.events[0]!.seq,
    })
    assert.deepEqual(
      after.events.map((event) => event.params),
      [{ requestId: 'r1' }]
    )
    await sessions.dispose()
  })

  void test('缓冲重复覆盖最早事件后保持到达顺序、游标与丢弃数', async () => {
    const sessions = new BrowserProtocolSessions()
    const fake = createChannel()
    const open = async () => fake.channel
    await sessions.read('s1', open, {})
    const other = createChannel()
    await sessions.read('s2', async () => other.channel, {})
    const capacity = BrowserProtocolLimits.bufferedEvents
    const total = 2 * capacity + 3
    for (let index = 0; index < total; index += 1) {
      fake.emit(index % 2 === 0 ? 'Network.dataReceived' : 'Log.entryAdded', { index })
      if (index % 3 === 0) other.emit('Page.loadEventFired', {})
    }
    const read = await sessions.read('s1', open, {})
    assert.equal(read.events.length, capacity)
    assert.equal(read.dropped, capacity + 3)
    assert.deepEqual(
      read.events.map((event) => event.params.index),
      Array.from({ length: capacity }, (_, index) => index + capacity + 3)
    )
    const tail = await sessions.read('s1', open, {
      after: read.events.at(-7)!.seq,
      method: 'Network.',
    })
    assert.deepEqual(
      tail.events.map((event) => event.params.index),
      [total - 5, total - 3, total - 1]
    )
    assert.deepEqual((await sessions.read('s1', open, { after: read.last })).events, [])
    await sessions.dispose()
  })

  void test('被拦下没人放行的请求到点由宿主放行，并记一条 Velar.requestAutoContinued；模型放行过的不管', async () => {
    const sessions = new BrowserProtocolSessions()
    const fake = createChannel()
    const open = async () => fake.channel
    await sessions.read('s1', open, {})
    fake.emit('Fetch.requestPaused', {
      requestId: 'kept',
      request: { url: 'https://example.test/api/a' },
    })
    fake.emit('Fetch.requestPaused', {
      requestId: 'released',
      request: { url: 'https://example.test/api/b' },
    })
    fake.emit(
      'Fetch.requestPaused',
      {
        requestId: 'released',
        request: { url: 'https://example.test/api/child' },
      },
      'child'
    )
    await sessions.send('s1', open, {
      method: 'Fetch.continueRequest',
      params: { requestId: 'released' },
    })
    setSystemTime(new Date(Date.now() + BrowserProtocolLimits.autoContinueMs + 1_000))
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_300))
    } finally {
      setSystemTime()
    }
    const continued = fake.sent
      .filter((command) => command.method === 'Fetch.continueRequest')
      .map((command) => (command.params as { requestId: string }).requestId)
    assert.deepEqual(continued, ['released', 'kept', 'released'])
    assert.equal(fake.sent.at(-1)?.sessionId, 'child')
    const note = (await sessions.read('s1', open, { method: 'Velar.requestAutoContinued' })).events
    assert.equal(note.length, 2)
    assert.equal(note[0]!.params.url, 'https://example.test/api/a')
    await sessions.dispose()
  })

  void test('通道自己断了就忘掉，下次用到重连；close 断开通道', async () => {
    const sessions = new BrowserProtocolSessions()
    const first = createChannel()
    const second = createChannel()
    const channels = [first.channel, second.channel]
    const open = async () => channels.shift()!
    await sessions.read('s1', open, {})
    first.drop()
    await sessions.send('s1', open, { method: 'Page.enable' })
    assert.deepEqual(
      second.sent.map((command) => command.method),
      ['Page.enable']
    )
    await sessions.close('s1')
    assert.equal(second.closedTimes(), 1)
    await sessions.dispose()
  })
})

void test('closing a pending protocol open is prompt and the late channel cannot replace a new one', async () => {
  const sessions = new BrowserProtocolSessions()
  const old = createChannel()
  const current = createChannel()
  let release!: (channel: BrowserProtocolChannel) => void
  const pending = sessions.send(
    's',
    () =>
      new Promise<BrowserProtocolChannel>((resolve) => {
        release = resolve
      }),
    { method: 'Old.command' }
  )
  const rejected = assert.rejects(pending, (error: any) => error.code === 'CLOSED')
  await sessions.close('s')
  await sessions.send('s', async () => current.channel, { method: 'New.command' })
  release(old.channel)
  await rejected
  await sessions.send(
    's',
    async () => {
      throw new Error('current channel must stay registered')
    },
    { method: 'New.again' }
  )
  assert.deepEqual(old.sent, [])
  assert.equal(old.closedTimes(), 1)
  assert.deepEqual(
    current.sent.map((item) => item.method),
    ['New.command', 'New.again']
  )
  await sessions.dispose()
})

void test('protocol sessions can be used again after closing all sessions', async () => {
  const sessions = new BrowserProtocolSessions()
  const first = createChannel()
  const second = createChannel()
  await sessions.read('s', async () => first.channel, {})
  await sessions.dispose()
  await sessions.read('new', async () => second.channel, {})
  assert.equal(first.closedTimes(), 1)
  assert.equal(second.closedTimes(), 0)
  await sessions.dispose()
  assert.equal(second.closedTimes(), 1)
})

void test('a protocol detach rejection during closeAllSessions does not escape runtime cleanup', async () => {
  const runtime = new ElectronBrowserRuntime()
  const context = { url: 'https://example.test/', workspaceRoot: '/unused' }
  const first = createChannel()
  const next = createChannel()
  const driver = (channel: BrowserProtocolChannel) =>
    ({
      isDestroyed: () => false,
      getURL: () => context.url,
      getTitle: () => '',
      openProtocolChannel: async () => channel,
    }) as BrowserPageDriver
  try {
    runtime.attachExternalPageDriver(
      'session',
      driver({
        ...first.channel,
        close: async () => {
          await first.channel.close()
          throw new Error('test detach failure')
        },
      })
    )
    await runtime.sendProtocolCommand('session', context, { method: 'Runtime.enable' })

    runtime.closeAllSessions()
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(first.closedTimes(), 1)
    runtime.attachExternalPageDriver('session', driver(next.channel))
    await runtime.sendProtocolCommand('session', context, { method: 'Page.enable' })
    assert.equal(next.sent[0]!.method, 'Page.enable')
  } finally {
    runtime.dispose()
  }
})

void test('replacing an embedded page retires its model channel and refs without destroying the host page', async () => {
  const old = createChannel()
  const current = createChannel()
  const external = createChannel()
  const createPage = (id: number) => {
    let url = `https://page-${id}.test/`
    return Object.assign(new EventEmitter(), {
      id,
      session: new EventEmitter(),
      isDestroyed: () => false,
      getURL: () => url,
      getTitle: () => `Page ${id}`,
      setWindowOpenHandler: () => undefined,
      loadURL: async (next: string) => {
        url = next
      },
    })
  }
  const firstPage = createPage(1)
  const secondPage = createPage(2)
  const runtime = new ElectronBrowserRuntime({
    externalBrowserLauncher: {
      launch: async () => {
        throw new Error('not an external page')
      },
    },
    createPageDriver: ({ webContents }) => ({
      kind: 'webview',
      getURL: () => webContents.getURL(),
      getTitle: () => webContents.getTitle(),
      isDestroyed: () => webContents.isDestroyed(),
      executeJavaScript: async () => undefined as never,
      navigateTo: async () => ({ url: webContents.getURL(), title: webContents.getTitle() }),
      refreshPageState: async () => ({ url: webContents.getURL(), title: webContents.getTitle() }),
      bringToFront: async () => undefined,
      openProtocolChannel: async () => (webContents.id === 1 ? old.channel : current.channel),
    }),
  })
  const owned = runtime as unknown as {
    attachEmbeddedPageSession(sessionId: string, page: unknown): Promise<unknown>
    targetRefs: BrowserTargetRefStore
    interaction: { clearInputState(sessionId: string): void }
  }
  const context = { url: firstPage.getURL(), workspaceRoot: '/test-browser' }
  try {
    await owned.attachEmbeddedPageSession('s', firstPage)
    await runtime.sendProtocolCommand('s', context, { method: 'Old.command' })
    const target = { ref: '@e1', css: '#old', text: null, name: null, role: null, attributes: {} }
    owned.targetRefs.storeTargets('s', [target])
    let clearedInputs = 0
    const clearInputState = owned.interaction.clearInputState.bind(owned.interaction)
    owned.interaction.clearInputState = (sessionId) => {
      clearedInputs++
      clearInputState(sessionId)
    }
    await owned.attachEmbeddedPageSession('s', secondPage)
    assert.equal(old.closedTimes(), 1)
    assert.equal(clearedInputs, 1)
    assert.throws(() => owned.targetRefs.hydrateTarget('s', target), { code: 'VALIDATION' })
    await runtime.sendProtocolCommand('s', context, { method: 'New.command' })
    assert.deepEqual(
      old.sent.map((item) => item.method),
      ['Old.command']
    )
    assert.deepEqual(
      current.sent.map((item) => item.method),
      ['New.command']
    )
    assert.equal(firstPage.getURL(), 'https://page-1.test/')
    runtime.attachExternalPageDriver('s', {
      kind: 'external',
      getURL: () => 'https://external.test/',
      getTitle: () => 'External',
      isDestroyed: () => false,
      executeJavaScript: async () => undefined as never,
      navigateTo: async () => ({ url: 'https://external.test/', title: 'External' }),
      refreshPageState: async () => ({ url: 'https://external.test/', title: 'External' }),
      bringToFront: async () => undefined,
      openProtocolChannel: async () => external.channel,
    })
    await runtime.sendProtocolCommand('s', context, { method: 'External.command' })
    assert.equal(current.closedTimes(), 1)
    await owned.attachEmbeddedPageSession('s', firstPage)
    await runtime.sendProtocolCommand('s', context, { method: 'External.again' })
    assert.equal(external.closedTimes(), 0)
    assert.deepEqual(
      external.sent.map((item) => item.method),
      ['External.command', 'External.again']
    )
  } finally {
    runtime.dispose()
  }
})
