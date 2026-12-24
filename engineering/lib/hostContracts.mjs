// 用途：通过各产品的真实命令台适配器验证同一组调用，显式区分宿主会话和沙箱策略。
import assert from 'node:assert/strict'

export function consoleContracts(test, host, create) {
  if (!['desktop', 'workbench'].includes(host)) throw new Error('Unknown console host')
  const workspace = host === 'workbench'
  function fixture({ rejectStart = false, cancel = false } = {}) {
    const events = []
    const controller = new AbortController()
    const { signal } = controller
    const task = { id: '1', command: 'build', status: 'running', secret: 'private' }
    const shells = {
      async startConsoleCommand(...args) {
        events.push(['start', ...args])
        if (rejectStart) throw new Error('probe')
        return { task }
      },
      async listBackgroundTasks(...args) {
        events.push(['list', ...args])
        return [task]
      },
      async readConsoleOutput(...args) {
        events.push(['read', ...args])
        return { text: 'line', cursor: 5, droppedChars: 0, status: 'running', secret: 'private' }
      },
      async terminateBackgroundTask(...args) {
        events.push(['stop', ...args])
        return { terminated: true, statusAfter: 'done', message: 'ok', secret: 'private' }
      },
    }
    const module = create(shells, 'parent', '/work', true, async (command, provided) => {
      events.push(['confirm', command, provided])
      if (cancel) controller.abort()
    })
    async function run(operation, params = {}) {
      const input = { ...params, sessionId: 'untrusted', cwd: '/other', sandbox: false }
      return module.operations[operation].run(input, {
        invocation: {
          id: 'call',
          sessionId: 'child',
          executionId: 'test',
          binding: module.binding,
          operation,
          input,
          inputFingerprint: 'test',
          requestFingerprint: 'test',
        },
        signal,
        attach: () => {},
        recordEffect: (effect) => events.push(effect),
      })
    }
    return { events, run, signal, controller }
  }
  const sessionId = workspace ? 'parent' : 'child'
  const scope = workspace ? ['/work'] : []
  const summary = { taskId: '1', command: 'build', status: 'running' }
  for (const rejectStart of [true, false])
    test(`${host} start preserves ownership, confirmation and effects (reject=${rejectStart})`, async () => {
      const { events, run, signal } = fixture({ rejectStart })
      const result = run('start', { command: 'build' })
      if (rejectStart) await assert.rejects(result, /probe/u)
      else assert.deepEqual(await result, summary)
      assert.deepEqual(events, [
        ...(workspace ? [['confirm', 'build', signal]] : []),
        'unknown',
        [
          'start',
          { sessionId, command: 'build', cwd: '/work', ...(workspace ? { sandbox: true } : {}) },
          ...(workspace ? [signal] : []),
        ],
        ...(rejectStart ? [] : ['committed']),
      ])
      if (workspace) {
        assert.equal(events[0][2], signal)
        assert.equal(events[2][2], signal)
      }
    })
  test(`${host} list, read and stop use trusted scope and expose only contract fields`, async () => {
    const { events, run } = fixture()
    assert.deepEqual(await run('list'), [summary])
    assert.deepEqual(await run('read', { taskId: '1', cursor: 0 }), {
      text: 'line',
      cursor: 5,
      droppedChars: 0,
      status: 'running',
    })
    assert.deepEqual(await run('stop', { taskId: '1' }), {
      terminated: true,
      status: 'done',
      message: 'ok',
    })
    assert.deepEqual(events, [
      'none',
      ['list', { sessionId }, ...scope],
      'none',
      ['read', { sessionId, taskId: '1', cursor: 0 }, ...scope],
      'unknown',
      ['stop', { sessionId, taskId: '1', force: true }, ...scope],
      'committed',
    ])
  })
  test(`${host} cancellation prevents side effects`, async () => {
    const { events, run, controller, signal } = fixture({ cancel: true })
    if (!workspace) controller.abort()
    await assert.rejects(run('start', { command: 'build' }), { name: 'AbortError' })
    assert.deepEqual(events, workspace ? [['confirm', 'build', signal]] : [])
  })
}
