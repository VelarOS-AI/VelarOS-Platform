import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { localContextStorage } from '@velaros-ai/context/node'
import { modelRequestEncoder } from '@velaros-ai/kernel'

import { ProgramContext } from '../../../dist/act/runtime/impl/ProgramContext.js'

import { done, historyEntries, marker, modelText, runtimeFrame } from './support/model-turn.mjs'
import { createTestRuntime as createRuntime } from './support/runtime-fixture.mjs'

const block = (request, head, source = '') =>
  `${marker(request)} ${head}\n${source}${source ? '\n' : ''}${marker(request)}\n`
const finish = { type: 'finish', reason: 'stop' }
const platformHasDefaultConfinement = process.platform === 'darwin' || process.platform === 'linux'
test('INV-86 a whitespace-stalled response performs no write and starts no repair request', async (t) => {
  const f = await fixture(t, async function* (request) {
    yield {
      type: 'text',
      text: block(request, 'execute', "import {write} from 'test:ops';await write('unsafe');"),
    }
    yield { type: 'text', text: ' '.repeat(4096) }
    yield { type: 'text', text: '\n' }
    yield { type: 'usage', inputTokens: 1000, outputTokens: 1100 }
    yield finish
  })
  const events = await collect(f)
  assert.equal(f.calls, 1)
  assert.deepEqual(f.writes, [])
  assert(events.some((event) => event.type === 'error' && /持续输出空白/u.test(event.message)))
  const trace = await f.runtime.trace('s', { fullContent: true })
  assert.equal(trace.turns.length, 1)
  assert.equal(trace.turns[0].executions.length, 0)
  const decision = JSON.parse(trace.turns[0].decision.body)
  assert.equal(decision.status, 'rejected')
  assert(!decision.usage)
  assert(trace.turns[0].response.body.endsWith(`${' '.repeat(4096)}\n`))
})
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(check) {
  const deadline = Date.now() + 4000
  while (!(await check())) {
    assert(Date.now() < deadline, 'test condition timed out')
    await wait(5)
  }
}
async function fixture(t, stream, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), 'scriptact-text-'))
  const storage = localContextStorage({ path: join(root, 'state.sqlite') })
  const f = {
    root,
    frames: [],
    calls: 0,
    writes: [],
    started: [],
    reads: 0,
    release: () => {},
    activeWrites: 0,
    maxWrites: 0,
  }
  const barrier = new Promise((resolve) => {
    f.release = resolve
  })
  const model = {
    id: 'text-test',
    limits: { contextTokens: 200000, inputTokens: 180000, outputTokens: 4000 },
    estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'test' }),
    async *stream(request) {
      f.frames.push(runtimeFrame(request))
      f.calls++
      yield* stream(request, f)
    },
  }
  const module = {
    binding: { moduleId: 'test:ops', instanceId: 'ops', generation: 1, schemaRevision: '1' },
    summary: 'controlled test host',
    operations: {
      read: {
        summary: 'read',
        effects: 'none',
        input: { type: 'null' },
        output: { type: 'integer' },
        run: () => ++f.reads,
      },
      wait: {
        summary: 'barrier',
        effects: 'none',
        input: { type: 'integer' },
        output: { type: 'integer' },
        run: async (value) => {
          f.started.push(value)
          await barrier
          return value
        },
      },
      write: {
        summary: 'write',
        effects: 'write',
        input: { type: 'string' },
        output: { type: 'null' },
        run: async (value) => {
          f.activeWrites++
          f.maxWrites = Math.max(f.maxWrites, f.activeWrites)
          await wait(15)
          f.writes.push(value)
          await writeFile(join(root, 'result.txt'), value)
          f.activeWrites--
          return null
        },
      },
    },
  }
  const runtime = await createRuntime({
    storage,
    model,
    modules: [module],
    ...extra,
  })
  const session = await runtime.openSession('s')
  Object.assign(f, {
    runtime,
    session,
    storage,
    model,
    programs: new ProgramContext('s', session.context, storage),
  })
  t.after(async () => {
    f.release()
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })
  return f
}
async function collect(f, input = 'Continue', signal) {
  const events = []
  for await (const event of f.session.submit(input, signal)) events.push(event)
  return events
}
const assertDone = (events) =>
  assert.equal(events.at(-1).status, 'completed', JSON.stringify(events))
const write = "import {write} from 'test:ops';await write('one');"

test('text transport appends its complete input and issues a fresh control marker', async (t) => {
  const requests = []
  const f = await fixture(t, async function* (request) {
    requests.push(request)
    if (requests.length === 1) {
      yield { type: 'text', text: block(request, 'execute', 'console.log(1)') }
      yield finish
    } else yield* done(request)
  })
  assertDone(await collect(f))
  assert.equal(requests.length, 2)
  const [first, second] = requests
  const prior = modelRequestEncoder.messages(first).map(({ cacheBreakpoint, ...item }) => item)
  const next = modelRequestEncoder.messages(second).map(({ cacheBreakpoint, ...item }) => item)
  assert.deepEqual(next.slice(0, prior.length), prior)
  assert.notEqual(marker(first), marker(second))
  assert(second.protocol.includes(marker(second)))
})

test('INV-13 two identical execute blocks both run once, in order, with separate identities', async (t) => {
  const f = await fixture(t, async function* (request, f) {
    if (f.calls === 1) {
      yield {
        type: 'text',
        text: block(request, 'execute', write) + block(request, 'execute()', write),
      }
      yield finish
    } else yield* done(request)
  })
  assertDone(await collect(f))
  assert.deepEqual(f.writes, ['one', 'one'])
  assert.equal(f.maxWrites, 1)
  const jobs = f.frames[1].jobs
  assert.equal(jobs.length, 2)
  assert.notEqual(jobs[0].executionId, jobs[1].executionId)
  assert.equal(f.frames[1].results.length, 2)
})

test('INV-14 opaque blobs and host input arrive unchanged and frozen inside the real JS runner', async (t) => {
  const payload = 'const value = `Hello, ${name}`;\n```html\n<div title="quoted">世界</div>\n```\n'
  const inputs = { target: { path: 'result.txt' } }
  const f = await fixture(
    t,
    async function* (request, f) {
      if (f.calls === 1) {
        inputs.target.path = 'changed-after-frame'
        yield {
          type: 'text',
          text: `Before\n${block(request, 'blobs("payload")', payload)}${block(request, 'execute({inputRef:"host:target"})', `import {input,blobs} from 'velaros:program';import {write} from 'test:ops';import {output} from 'velaros';output({frozen:Object.isFrozen(input),path:input.path});await write(blobs.payload);`)}After\n`,
        }
        yield finish
      } else {
        assert(modelText(request).includes('import {input,blobs}'))
        yield* done(request)
      }
    },
    { inputs: () => inputs }
  )
  const events = await collect(f)
  assertDone(events)
  assert.equal(await readFile(join(f.root, 'result.txt'), 'utf8'), payload)
  assert.equal(
    events
      .filter((event) => event.type === 'text')
      .map((event) => event.text)
      .join(''),
    'Before\n'
  )
  const stored = await f.storage.load('s')
  const response = stored.records.find((record) => record.title === 'model-response')
  const decision = JSON.parse(await f.storage.get('s', response.objectId))
  assert.equal(decision.decoded.message, 'Before\n')
  assert.match((await f.session.context.read(decision.rawRef)).text, /After\n$/)
  assert.match(f.frames[1].results[0].text, /"frozen":true/)
  assert.match(f.frames[1].results[0].text, /result.txt/)
})

test('preflight fixes a literal log once and records both immutable sources', async (t) => {
  const source = '// sample\nconsole.log([1,2]))'
  const f = await fixture(t, async function* (request, state) {
    if (state.calls === 1) {
      yield { type: 'text', text: block(request, 'execute', source) }
      yield finish
    } else yield* done(request)
  })
  assertDone(await collect(f))
  const page = await f.runtime.trace('s', { fullContent: true })
  const [result] = page.turns[0].executions
  assert.equal(result.status, 'succeeded', JSON.stringify(result.failure))
  assert.equal(result.source, source.slice(0, -1))
  const original = result.preflight.applied.originalRef
  assert.equal(
    JSON.parse((await f.session.context.read({ sessionId: 's', id: original })).text).source,
    source
  )
  assert.equal(page.accounting.programs.initialSyntaxErrorRate, 1)
  assert.equal(page.accounting.programs.localRepairSuccessRate, 1)
  assert.equal(page.accounting.programs.repairTokens, 0)
  assert.equal(page.accounting.programs.visibleFailureRate, 0)
})

test('preflight requires confirmation for calls and accepts draft edits with a known repair cost', async (t) => {
  const source = "import {write} from 'test:ops';await write('once'))"
  const f = await fixture(t, async function* (request, state) {
    if (state.calls === 1) {
      yield { type: 'text', text: block(request, 'execute', source) }
      yield finish
    } else if (state.calls === 2) {
      assert.deepEqual(state.writes, [])
      const receipt = JSON.parse(state.frames[1].results[0].text)
      const [failed] = receipt.executions
      assert.equal(failed.suggestedEdits.length, 1)
      const { programFailure } = await import('../../../dist/act/runtime/utils/program-context.js')
      const summary = programFailure({
        executions: [{ status: 'rejected', code: 'CANCELLED' }, failed],
      })
      assert.equal(summary.draftRef, failed.draftRef)
      assert.deepEqual(summary.suggestedEdits, failed.suggestedEdits)
      const edit = { sourceRef: failed.draftRef, edits: failed.suggestedEdits }
      yield { type: 'text', text: block(request, `execute(${JSON.stringify(edit)})`) }
      yield { type: 'usage', inputTokens: 80, outputTokens: 20 }
      yield finish
    } else yield* done(request)
  })
  assertDone(await collect(f))
  assert.deepEqual(f.writes, ['once'])
  const page = await f.runtime.trace('s', { fullContent: true })
  assert.equal(
    page.turns[1].executions[0].preflight.retryOf,
    page.turns[0].executions[0].preflight.draftRef
  )
  assert.deepEqual(page.accounting.programs, {
    initial: 1,
    syntaxErrors: 1,
    initialSyntaxErrorRate: 1,
    automatic: 0,
    retries: 1,
    localRepairSuccessRate: 1,
    repairTokens: 100,
    visible: 1,
    failures: 0,
    visibleFailureRate: 0,
  })
})

test('repair accounting handles missing and mixed usage, runtime failures remain visible', async () => {
  const { programAccounting } = await import('../../../dist/act/runtime/utils/trace-accounting.js')
  const retry = {
    status: 'failed',
    preflight: { retryOf: 'd', syntaxError: false },
    failure: { code: 'PROGRAM_ERROR' },
  }
  const turn = {
    runId: 'r',
    executions: [retry],
    observation: { registration: null },
    modelAccounting: { usage: { inputTokens: null, outputTokens: null } },
  }
  const unknown = programAccounting([turn])
  assert.equal(unknown.repairTokens, null)
  assert.equal(unknown.initialSyntaxErrorRate, null)
  assert.equal(unknown.visibleFailureRate, 1)
  assert.equal(unknown.localRepairSuccessRate, 1)
  const mixed = {
    ...turn,
    executions: [retry, { status: 'succeeded', preflight: { syntaxError: false } }],
    modelAccounting: { usage: { inputTokens: 5, outputTokens: 3 } },
  }
  assert.equal(programAccounting([mixed]).repairTokens, null)
  assert.equal(programAccounting([mixed]).visibleFailureRate, 0.5)
  assert.equal(programAccounting([]).localRepairSuccessRate, null)
})

test('ambiguous repair blocks the batch and leaves the failed draft available', async (t) => {
  const f = await fixture(t, async function* (request, state) {
    if (state.calls === 1) {
      yield {
        type: 'text',
        text:
          block(request, 'execute', write) +
          block(request, 'execute', 'console.log(42))') +
          block(request, 'execute', 'send(format(a,b)'),
      }
      yield finish
    } else yield* done(request)
  })
  assertDone(await collect(f))
  assert.deepEqual(f.writes, [])
  const receipt = JSON.parse(f.frames[1].results[0].text)
  assert.equal(receipt.executed, false)
  assert.equal(receipt.executions[1].code, 'SCRIPT_CHECK')
  assert(!receipt.executions[1].preflight.applied)
  assert.equal(receipt.executions[1].suggestedEdits.length, 1)
  assert(receipt.executions[2].draftRef)
  assert(!receipt.executions[2].suggestedEdits)
})

// 六个历史失败的脱敏最小复现：只解析，不执行脚本内的文件编辑或部署命令。
test('repair candidates reproduce historical edits or defer ambiguous intent', async () => {
  const { createKernelScriptSession } = await import('@velaros-ai/script')
  const { proposeRepair } = await import('../../../dist/act/runtime/utils/program-repair.js')
  const script = createKernelScriptSession({
    runner: { environment: 'node' },
    runtime: { list: () => ({ items: [], nextOffset: null }) },
    sessionId: 'offline',
    executionId: 'dry',
    allowedModules: [],
    packages: [],
    mode: 'execute',
  })
  const fixtures = [
    [
      'const lines=[];console.log(lines.filter(l=>l.includes(1)))}',
      'const lines=[];console.log(lines.filter(l=>l.includes(1)))',
    ],
    ["const edits=[];edits.push({path:'a'}])", "const edits=[];edits.push({path:'a'})"],
    ["const edit={[...[]+'tests/'+p]:[]}", undefined],
    [
      'const xs=[];console.log({items:xs.map(x=>x?1:0})',
      'const xs=[];console.log({items:xs.map(x=>x?1:0)})',
    ],
    ['const cmd=`"${compose[@]}" ps`', 'const cmd=`"\\${compose[@]}" ps`'],
  ]
  for (const [source, expected] of fixtures) {
    const check = script.check({ source })
    assert(!check.ok)
    const candidate = proposeRepair({ source }, check.diagnostics, script)
    assert.equal(candidate?.program.source, expected, source)
    assert(!candidate?.automatic)
  }
})

test('nested language: shell interpolation is not a JS binding, actual variables and raw strings remain intact', async () => {
  const { checkModelProgram } = await import('../../../dist/act/runtime/utils/program-checks.js')
  const { diagnosticContext } = await import('../../../dist/act/runtime/utils/program-repair.js')
  const source = 'const text=`echo ${PIPESTATUS[0]}`'
  assert.match(checkModelProgram({ source }).message, /blobs.script/)
  for (const code of [
    'const PIPESTATUS=[42];' + source,
    'const text=`echo \\${PIPESTATUS[0]}`',
    "const text='echo ${PIPESTATUS[0]}'",
    'const text=`${Math.PI}`',
  ])
    assert(!checkModelProgram({ source: code }))
  const long = ' '.repeat(900) + 'const cmd=`echo ${compose[@]}`'
  const item = diagnosticContext(long, {
    code: 1109,
    line: 1,
    column: long.indexOf('@') + 1,
    message: 'Expression expected.',
  })
  assert.match(item.message, /blobs.script/)
  assert.match(item.frame, /compose\[@\].*\n.*\^/)
  assert(item.frame.length <= 240)
})

test('raw payloads survive shell Python SQL and JS nesting without evaluating the inner languages', async (t) => {
  const body = [
    'echo "${compose[@]}" ${PIPESTATUS[0]}',
    'print(r"a\\b\\d+")',
    'SELECT `type` FROM `events`',
    'const x = `${notJS}`',
  ].join('\n')
  const f = await fixture(t, async function* (request, state) {
    if (state.calls === 1) {
      yield {
        type: 'text',
        text:
          block(request, 'blobs("script")', body) +
          block(
            request,
            'execute',
            "import {blobs} from 'velaros:program';import {write} from 'test:ops';await write(blobs.script)"
          ),
      }
      yield finish
    } else yield* done(request)
  })
  assertDone(await collect(f))
  assert.deepEqual(f.writes, [body])
})

test('static checks reject unbound calls before execution', async () => {
  const { checkModelProgram } = await import('../../../dist/act/runtime/utils/program-checks.js')
  assert.match(checkModelProgram({ source: 'await wait(1)' }).message, /wait/)
  assert(!checkModelProgram({ source: 'await wait(1);function wait(){}' }))
  assert(!checkModelProgram({ source: "import {read} from 'test:ops'; await read()" }))
  assert.match(
    checkModelProgram({ source: "import {blobs} from 'velaros:program';blobs.missing.trim()" })
      .message,
    /缺少原文绑定/
  )
})

test('text execution checks the erased TypeScript entry before any write', async (t) => {
  const f = await fixture(t, async function* (request, state) {
    if (state.calls === 1) {
      assert.match(request.instructions + request.protocol, /TypeScript/)
      yield {
        type: 'text',
        text: block(
          request,
          'execute',
          "import {write} from 'test:ops';const value: string = 'unsafe';await write(value);await 'literal'();"
        ),
      }
      yield finish
    } else yield* done(request)
  })
  assertDone(await collect(f))
  assert.deepEqual(f.writes, [])
  assert.match(f.frames[1].results[0].text, /字面量不能当作函数调用/)
})

test('whole-response preflight rejects later invalid code without executing an earlier valid block', async (t) => {
  const f = await fixture(t, async function* (request, f) {
    if (f.calls === 1) {
      yield {
        type: 'text',
        text: block(request, 'execute', write) + block(request, 'execute', 'const = ;'),
      }
      yield finish
    } else yield* done(request)
  })
  assertDone(await collect(f))
  assert.deepEqual(f.writes, [])
  assert.match(f.frames[1].results[0].text, /SCRIPT_CHECK/)
})

test('background reads overlap, plain Markdown waits for events, and completion waits for real results', async (t) => {
  let afterWait = false
  const f = await fixture(t, async function* (request, f) {
    if (f.calls === 1) {
      yield {
        type: 'text',
        text: [1, 2]
          .map((n) =>
            block(
              request,
              'execute({async:"service"})',
              `import {wait} from 'test:ops';import {output} from 'velaros';output(await wait(${n}));`
            )
          )
          .join(''),
      }
      yield finish
    } else if (f.calls === 2) {
      await until(() => f.started.length === 2)
      setTimeout(() => {
        afterWait = true
        f.release()
      }, 40)
      yield { type: 'text', text: 'Waiting for the results.' }
      yield finish
    } else {
      assert(afterWait)
      yield* done(request)
    }
  })
  const events = await collect(f)
  assertDone(events)
  assert(events.some((event) => event.type === 'state' && event.status === 'waiting'))
  assert(f.calls <= 5)
  assert.equal(f.frames.at(-1).results.length, 2)
})

test('a retain=1 background result arriving during model generation survives that frame acknowledgement', async (t) => {
  const f = await fixture(
    t,
    async function* (request, f) {
      if (f.calls === 1) {
        yield {
          type: 'text',
          text: block(
            request,
            'execute({async:"service"})',
            "import {wait} from 'test:ops';import {output} from 'velaros';output(await wait(7));"
          ),
        }
        yield finish
      } else if (f.calls === 2) {
        assert.equal(f.frames.at(-1).results.length, 0)
        await until(() => f.started.length === 1)
        f.release()
        await until(async () => (await f.programs.state()).leases.length === 1)
        yield* done(request)
      } else {
        assert.equal(f.frames.at(-1).results.length, 1)
        assert.equal(f.frames.at(-1).results[0].remainingTurns, 1)
        yield* done(request)
      }
    },
    { protocol: { defaultRetain: 1 } }
  )
  assertDone(await collect(f))
  assert.equal(f.calls, 3)
  assert.equal((await f.programs.state()).leases.length, 0)
})

test('protocol repair reuses the frame and does not rerun stable observation', async (t) => {
  const tags = []
  const f = await fixture(t, async function* (request, f) {
    tags.push(marker(request))
    if (f.calls === 1) {
      yield { type: 'text', text: `${marker(request)} invalid()` }
      yield finish
    } else yield* done(request)
  })
  await f.session.observe({
    source: "import {read} from 'test:ops';import {output} from 'velaros';output(await read());",
  })
  assertDone(await collect(f))
  assert.equal(f.reads, platformHasDefaultConfinement ? 1 : 0)
  if (!platformHasDefaultConfinement)
    assert.match(f.frames[0].observation.text, /SHELL_CONFINEMENT_UNAVAILABLE/)
  assert.equal(tags[0], tags[1])
  assert.equal(f.frames[0].programFrame.id, f.frames[1].programFrame.id)
})

test('INV-84 short random markers reject a prior frame before dispatch and preserve same-frame repair', async (t) => {
  const tags = []
  const f = await fixture(t, async function* (request, f) {
    const tag = marker(request)
    tags.push(tag)
    assert.match(tag, /^@@s[0-9a-f]{8}$/u)
    if (f.calls === 1) {
      yield { type: 'text', text: block(request, 'execute()', write) }
      yield finish
    } else if (f.calls === 2) {
      assert.notEqual(tag, tags[0])
      yield {
        type: 'text',
        text: `${tags[0]} execute()\nimport {write} from 'test:ops';await write('stale');\n${tags[0]}\n`,
      }
      yield finish
    } else {
      assert.deepEqual(f.writes, ['one'])
      if (f.calls === 3) assert.equal(tag, tags[1])
      yield* done(request)
    }
  })
  assertDone(await collect(f))
  assert.equal(f.calls, 3)
  assert.deepEqual(f.writes, ['one'])
  const trace = await f.runtime.trace('s', { fullContent: true })
  assert.equal(
    JSON.parse(trace.turns[1].request.body).requestAudit.requestFingerprint.systemHash,
    JSON.parse(trace.turns[0].request.body).requestAudit.requestFingerprint.systemHash
  )
  assert.equal(trace.turns[1].repair, 0)
  assert.equal(trace.turns[2].repair, 1)
})

test('INV-84 short marker collisions extend after a persistent session is reopened', async (t) => {
  const tags = []
  const f = await fixture(t, async function* (request) {
    tags.push(marker(request))
    yield* done(request)
  })
  t.mock.method(crypto, 'getRandomValues', (values) => {
    assert(values instanceof Uint32Array)
    assert.equal(values.length, 4)
    values.set([0x12345678, 0, 0, 0])
    return values
  })
  assertDone(await collect(f))
  assert.equal(tags[0], '@@s12345678')
  await f.session.close()
  const next = await f.runtime.openSession('s')
  assert.notEqual(next, f.session)
  f.session = next
  assertDone(await collect(f))
  assert.equal(tags[1], '@@s123456780')
  assertDone(await collect(f))
  assert.equal(tags[2], '@@s1234567800')
  const state = await f.storage.load('s')
  assert.deepEqual(
    state.records
      .filter((record) => record.title.startsWith('runtime:frame-marker:'))
      .map((record) => record.title.slice('runtime:frame-marker:'.length)),
    tags
  )
})

test('explicit observation clear removes the next-frame rerun', async (t) => {
  const f = await fixture(t, async function* (request, f) {
    if (f.calls === 1) {
      yield { type: 'text', text: block(request, 'observe({clear:true})') }
      yield finish
    } else yield* done(request)
  })
  await f.session.observe({ source: "import {read} from 'test:ops';await read();" })
  assertDone(await collect(f))
  assert.equal(f.reads, platformHasDefaultConfinement ? 1 : 0)
  if (!platformHasDefaultConfinement)
    assert.match(f.frames[0].observation.text, /SHELL_CONFINEMENT_UNAVAILABLE/)
  assert.equal(f.frames[1].observation.sourceRef, null)
})

test('closing marker repair names the same frame and executes the corrected batch only once', async (t) => {
  let originalMarker
  const second = "import {write} from 'test:ops';await write('two');"
  const f = await fixture(t, async function* (request, f) {
    if (f.calls === 1) {
      originalMarker = marker(request)
      yield {
        type: 'text',
        text: `${block(request, 'execute()', write)}${originalMarker} execute()\n${second}\n${originalMarker}x\n`,
      }
      yield finish
    } else if (f.calls === 2) {
      assert.equal(marker(request), originalMarker)
      assert.deepEqual(f.writes, [])
      const repair = modelText(request).split('本帧上次响应未通过校验').at(-1)
      assert(repair.includes(`闭合行必须逐字为：\n${originalMarker}\n`))
      assert.match(repair, /重新输出完整响应/)
      yield {
        type: 'text',
        text: block(request, 'execute()', write) + block(request, 'execute()', second),
      }
      yield finish
    } else yield* done(request)
  })
  assertDone(await collect(f))
  assert.equal(f.calls, 3)
  assert.deepEqual(f.writes, ['one', 'two'])
})

test('a conversational question is accepted without requiring an interaction tool', async (t) => {
  const f = await fixture(t, async function* () {
    yield { type: 'text', text: 'Please choose a destination.' }
    yield finish
  })
  const events = await collect(f)
  assert.equal(events.at(-1).status, 'completed')
  assert.equal(f.calls, 1)
  assert.equal((await f.session.view.inspect()).status, 'completed')
  assert.deepEqual(f.writes, [])
})

test('user-only image input remains multimodal across calls and is recorded as user evidence', async (t) => {
  const data =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a+9sAAAAASUVORK5CYII='
  const f = await fixture(t, async function* (request) {
    assert.equal(request.images[0].data, data)
    assert.equal(request.images[0].origin, 'user')
    assert(!modelText(request).includes(data))
    yield* done(request)
  })
  assertDone(
    await collect(f, {
      images: [{ type: 'image-data', mediaType: 'image/png', data, label: 'pixel' }],
    })
  )
  assertDone(await collect(f, 'Describe that image again'))
})

test('concurrent writes are serialized at the shared capability boundary', async (t) => {
  const f = await fixture(t, async function* (request, f) {
    if (f.calls === 1) {
      yield {
        type: 'text',
        text:
          block(request, 'execute({async:true})', write) +
          block(request, 'execute({async:true})', write),
      }
      yield finish
    } else yield* done(request)
  })
  assertDone(await collect(f))
  assert.equal(f.writes.length, 2)
  assert.equal(f.maxWrites, 1)
})

test('cancellation after effect admission still prevents the handler from running', async (t) => {
  const controller = new AbortController()
  const f = await fixture(
    t,
    async function* (request, f) {
      if (f.calls === 1) {
        yield { type: 'text', text: block(request, 'execute', write) }
        yield finish
      } else yield* done(request)
    },
    {
      onMetric: (metric) => {
        if (metric.phase === 'effect-wait' && metric.operation === 'test:ops.write')
          controller.abort()
      },
    }
  )
  const events = await collect(f, 'cancel at admission', controller.signal)
  assert.equal(events.at(-1).status, 'cancelled')
  assert.deepEqual(f.writes, [])
})

test('host-declared disjoint effects overlap through the real runner and emit wait/run timings', async (t) => {
  const metrics = []
  let active = 0
  let maxActive = 0
  let release
  const both = new Promise((resolve) => {
    release = resolve
  })
  const module = {
    binding: {
      moduleId: 'test:scoped',
      instanceId: 'resources',
      generation: 1,
      schemaRevision: '1',
    },
    summary: 'independent resources',
    operations: {
      write: {
        summary: 'write independent key',
        effects: 'write',
        input: { type: 'string' },
        output: { type: 'null' },
        run: async () => {
          active++
          maxActive = Math.max(active, maxActive)
          if (active === 2) release()
          await both
          active--
          return null
        },
      },
    },
  }
  const f = await fixture(
    t,
    async function* (request, f) {
      if (f.calls === 1)
        yield {
          type: 'text',
          text:
            block(
              request,
              'execute({async:true})',
              "import {write} from 'test:scoped';await write('a');"
            ) +
            block(
              request,
              'execute({async:true})',
              "import {write} from 'test:scoped';await write('b');"
            ),
        }
      else yield { type: 'text', text: `${marker(request)} done` }
      yield finish
    },
    {
      modules: [module],
      effectResources: (invocation) =>
        invocation.binding.moduleId === 'test:scoped' ? [String(invocation.input)] : undefined,
      onMetric: (metric) => metrics.push(metric),
    }
  )
  const timeout = setTimeout(() => release(), 5000)
  t.after(() => clearTimeout(timeout))
  assertDone(await collect(f))
  assert.equal(maxActive, 2)
  assert.equal(
    metrics.filter(
      (metric) => metric.phase === 'effect-run' && metric.operation === 'test:scoped.write'
    ).length,
    2
  )
  assert(metrics.some((metric) => metric.phase === 'effect-wait' && metric.succeeded))
})

test('a short ownership lease is renewed while a background task runs', async (t) => {
  const f = await fixture(
    t,
    async function* (request, f) {
      if (f.calls === 1) {
        yield {
          type: 'text',
          text: block(
            request,
            'execute({async:"service"})',
            "import {wait} from 'test:ops';await wait(1);"
          ),
        }
        yield finish
      } else if (f.calls === 2) {
        await until(() => f.started.length === 1)
        await wait(4500)
        f.release()
        yield* done(request)
      } else yield* done(request)
    },
    { context: { sources: [], limits: { leaseMs: 2000 } } }
  )
  assertDone(await collect(f))
  assert.equal((await f.session.view.inspect()).lease, null)
})

test('renewal during an in-flight frame preserves the newly granted exposure', async (t) => {
  const f = await fixture(t, async function* (request, f) {
    if (f.calls === 1) {
      const ref = f.frames[0].results[0].ref
      await f.programs.retain(ref, 1)
      yield* done(request)
    } else yield* done(request)
  })
  await f.session.context.append({ kind: 'user', body: 'Keep this result' })
  await f.session.execute({ source: "import {output} from 'velaros';output('keep');" }, 1)
  assertDone(await collect(f))
  assert.equal((await f.programs.state()).leases.length, 1)
  assertDone(await collect(f))
  assert.equal(f.frames[1].results[0].remainingTurns, 1)
  assert.equal((await f.programs.state()).leases.length, 0)
})

test('cancelling an async job stops later dispatch and releases the task lease', async (t) => {
  const controller = new AbortController()
  const f = await fixture(t, async function* (request, f) {
    if (f.calls === 1) {
      yield {
        type: 'text',
        text: block(
          request,
          'execute({async:"service"})',
          "import {wait,write} from 'test:ops';await wait(1);await write('late');"
        ),
      }
      yield finish
    } else {
      await until(() => f.started.length === 1)
      controller.abort()
      setTimeout(f.release, 20)
      yield* done(request)
    }
  })
  const events = await collect(f, 'cancel', controller.signal)
  assert.equal(events.at(-1).status, 'cancelled')
  await wait(80)
  assert.equal(f.writes.length, 0)
  assert.equal((await f.session.view.inspect()).lease, null)
  assert(!(await f.programs.state()).jobs.some((job) => ['queued', 'running'].includes(job.status)))
})

test('a fully settled process failure keeps its failed receipt and runs independent batch programs', async (t) => {
  const f = await fixture(t, async function* (request, f) {
    if (f.calls === 1) {
      yield {
        type: 'text',
        text:
          block(request, 'execute', 'throw new Error("stop batch");') +
          block(request, 'execute', write),
      }
      yield finish
    } else yield* done(request)
  })
  assertDone(await collect(f))
  assert.equal(f.writes.length, 1)
  assert(f.frames[1].jobs.some((job) => job.status === 'failed'))
  assert(f.frames[1].jobs.some((job) => job.status === 'succeeded'))
})

test('the next run recovers persisted queued and completed jobs without replaying source', async (t) => {
  const f = await fixture(t, async function* (request) {
    yield* done(request)
  })
  const goal = await f.session.context.append({ kind: 'user', body: 'Recover saved jobs' })
  const completed = await f.session.execute({ source: write })
  await f.programs.job({
    executionId: completed.executionId,
    sourceRef: completed.sourceRef,
    batchId: 'interrupted',
    status: 'running',
  })
  const queued = crypto.randomUUID()
  await f.programs.job({
    executionId: queued,
    sourceRef: completed.sourceRef,
    batchId: 'interrupted',
    status: 'queued',
  })
  await f.session.view.begin(goal.ref)
  await f.session.view.startStep(completed.executionId, undefined, true)
  await f.session.view.end()
  assertDone(await collect(f))
  assert.equal(f.writes.length, 1)
  const state = await f.programs.state()
  assert.equal(
    state.jobs.find((job) => job.executionId === completed.executionId).status,
    'succeeded'
  )
  assert.equal(state.jobs.find((job) => job.executionId === queued).status, 'cancelled')
  assert.deepEqual((await f.session.view.inspect()).activeExecutions, {})
})

test('raw blob names and nested input keys keep JSON semantics in the isolated runner', async (t) => {
  const f = await fixture(t, async function* (request, f) {
    if (f.calls === 1) {
      yield {
        type: 'text',
        text:
          block(request, 'blobs("__proto__")', 'literal data') +
          block(
            request,
            'execute({input:{"__proto__":{safe:1}}})',
            "import {input,blobs} from 'velaros:program';import {output} from 'velaros';output({blob:blobs['__proto__'],owned:Object.hasOwn(input,'__proto__'),frozen:Object.isFrozen(input['__proto__']),polluted:({}).safe===1});"
          ),
      }
      yield finish
    } else yield* done(request)
  })
  assertDone(await collect(f))
  const text = f.frames[1].results[0].text
  assert.match(text, /"blob":"literal data"/)
  assert.match(text, /"owned":true/)
  assert.match(text, /"frozen":true/)
  assert.match(text, /"polluted":false/)
})

test('ordinary text and file links are accepted once without inventing an execution', async (t) => {
  const text = '[报告](file:///tmp/report.docx)'
  const f = await fixture(t, async function* () {
    yield { type: 'text', text }
    yield finish
  })
  assertDone(await collect(f))
  assert.equal(f.calls, 1)
  assert.deepEqual(f.writes, [])
  const trace = await f.runtime.trace('s', { fullContent: true })
  assert.equal(trace.turns.length, 1)
  assert.equal(trace.turns[0].executions.length, 0)
  assert.equal(JSON.parse(trace.turns[0].decision.body).status, 'accepted')
  assert.equal(trace.turns[0].response.body, text)
})

test('INV-60 stable protocol rules survive changing frames and retries with scoped names and input snapshots', async (t) => {
  const inputs = { target: { value: 'original' } }
  let system
  let firstMarker
  const f = await fixture(
    t,
    async function* (request, f) {
      system ??= request.instructions
      assert.equal(request.instructions, system)
      assert.match(system, /sourceRef 复用归档源码/)
      assert.match(system, /结果未知(?:时不得|不)重跑/)
      assert.doesNotMatch(system, /@@s[0-9a-z]+|host:target|host:changed/)
      assert.doesNotMatch(request.compiledPrompt, /sourceRef 复用归档源码/)
      const protocol = request.protocol
      const tag = marker(request)
      assert(protocol.includes(`${tag} run()`))
      assert(protocol.includes(`${tag} finish`))
      assert.doesNotMatch(protocol, /@@s[0-9a-z]+ (?:execute|observe|done)/)
      if (f.calls === 1) {
        firstMarker = tag
        assert.match(protocol, /宿主参数：host:target/)
        delete inputs.target
        inputs.changed = { value: 'new' }
        yield { type: 'text', text: `${tag} run()\n${write}\n` }
      } else if (f.calls === 2) {
        assert.equal(tag, firstMarker)
        assert.deepEqual(f.writes, [])
        assert.match(protocol, /宿主参数：host:target/)
        assert(protocol.includes(`闭合行必须逐字为：\n${tag}`))
        yield {
          type: 'text',
          text: block(
            request,
            'run({inputRef:"host:target"})',
            "import {input} from 'velaros:program';import {write} from 'test:ops';await write(input.value);"
          ),
        }
      } else {
        assert.notEqual(tag, firstMarker)
        assert.match(protocol, /宿主参数：host:changed/)
        assert.doesNotMatch(protocol, /host:target/)
        yield { type: 'text', text: `${tag} finish` }
      }
      yield finish
    },
    {
      protocol: {
        allowed: ['blobs', 'execute', 'done'],
        names: { execute: 'run', done: 'finish' },
      },
      inputs: () => inputs,
    }
  )
  assertDone(await collect(f))
  assert.equal(f.calls, 3)
  assert.deepEqual(f.writes, ['original'])
})

test('INV-63 missing closure between blob and program rejects the whole response and repairs once', async (t) => {
  let firstMarker
  const f = await fixture(t, async function* (request, f) {
    const tag = marker(request)
    if (f.calls === 1) {
      firstMarker = tag
      assert.match(request.instructions, /blobs\("名称"\)[^\n]*原文[^\n]*反引号[^\n]*插值/)
      yield {
        type: 'text',
        text: `${block(request, 'execute()', write)}${tag} blobs("payload")\nrecovered\n${tag} execute()\n`,
      }
      yield finish
    } else if (f.calls === 2) {
      assert.equal(tag, firstMarker)
      assert.deepEqual(
        f.writes,
        [],
        'earlier valid block cannot execute before the whole response passes'
      )
      assert(request.protocol.includes(`闭合行必须逐字为：\n${tag}\n`))
      assert.match(request.protocol, /下一控制头不能代替闭合行/)
      yield {
        type: 'text',
        text:
          block(request, 'blobs("payload")', 'recovered') +
          block(
            request,
            'execute()',
            "import {blobs} from 'velaros:program';import {write} from 'test:ops';await write(blobs.payload);"
          ),
      }
      yield finish
    } else yield* done(request)
  })
  assertDone(await collect(f))
  assert.equal(f.calls, 3)
  assert.deepEqual(f.writes, ['recovered'])
})

test('INV-66 trailing closure spaces execute complete blob and program once without a repair call', async (t) => {
  const payload = 'preserved  \n  '
  const f = await fixture(t, async function* (request, f) {
    if (f.calls === 1) {
      const tag = marker(request)
      const response = `${tag} blobs("payload")\n${payload}\n${tag}  \r\n${tag} execute()\nimport {blobs} from 'velaros:program';import {write} from 'test:ops';await write(blobs.payload);\n${tag} `
      for (const char of response) yield { type: 'text', text: char }
      yield finish
    } else {
      assert.deepEqual(f.writes, [payload])
      yield* done(request)
    }
  })
  assertDone(await collect(f))
  assert.equal(f.calls, 2)
  assert.deepEqual(f.writes, [payload])
})

test('default text executions preserve earlier evidence across investigation and honor explicit release', async (t) => {
  let firstRef
  let firstBody
  const f = await fixture(t, async function* (request, f) {
    if (f.calls === 2) {
      const first = historyEntries(request).find((item) => item.origin === 'runtime-execution')
      firstRef = first.ref.id
      firstBody = first.text
    }
    if (f.calls <= 4) {
      yield {
        type: 'text',
        text: block(
          request,
          'execute',
          "import {output} from 'velaros';import {read} from 'test:ops';output({snapshot:await read()});"
        ),
      }
      yield finish
    } else if (f.calls === 5) {
      const first = historyEntries(request).find((item) => item.ref.id === firstRef)
      assert.equal(first.bodyIncluded, true)
      assert.equal(first.text, firstBody)
      assert.equal(f.reads, 4)
      yield {
        type: 'text',
        text: block(
          request,
          'execute',
          `import {materials} from 'velaros:system';await materials.release({ref:${JSON.stringify(firstRef)}});`
        ),
      }
      yield finish
    } else {
      assert.equal(
        historyEntries(request).find((item) => item.ref.id === firstRef).bodyIncluded,
        false
      )
      yield* done(request)
    }
  })
  assertDone(await collect(f))
  assert.equal(f.reads, 4)
  assert.match(
    (await f.session.context.read({ sessionId: 's', id: firstRef })).text,
    /"snapshot":1/
  )
})

test('an explicit eight-exposure result retires without replaying its producer', async (t) => {
  let firstRef
  const f = await fixture(
    t,
    async function* (request, f) {
      const results = historyEntries(request).filter((item) => item.origin === 'runtime-execution')
      if (f.calls === 2) firstRef = results[0].ref.id
      if (f.calls > 1) {
        // 八次曝光后租约结束、帧尾不再列出，已冻结的历史正文逐字保留，请求只往后加
        const first = results.find((item) => item.ref.id === firstRef)
        assert.equal(first.bodyIncluded, true)
        assert.equal(
          runtimeFrame(request).results.some((item) => item.ref === firstRef),
          f.calls <= 9
        )
      }
      if (f.calls === 10) {
        yield* done(request)
        return
      }
      yield {
        type: 'text',
        text: block(
          request,
          'execute()',
          f.calls === 1
            ? "import {output} from 'velaros';import {read} from 'test:ops';output({snapshot:await read()});"
            : `import {output} from 'velaros';output({step:${f.calls}});`
        ),
      }
      yield finish
    },
    { protocol: { defaultRetain: 8 } }
  )
  assertDone(await collect(f))
  assert.equal(f.reads, 1)
  assert.equal(
    (await f.programs.state()).leases.some((lease) => lease.ref === firstRef),
    false
  )
})

test('default results preserve the durable history while cumulative runtime frames stay within actual capacity', async (t) => {
  let prior = []
  let firstRef
  let discardedFrames = false
  let previousSegment
  const f = await fixture(t, async function* (request, f) {
    const segment = (await f.session.history.segment(new AbortController().signal)).id
    if (previousSegment && segment !== previousSegment) {
      discardedFrames = true
      prior = []
    }
    previousSegment = segment
    const history = request.history
      .filter((message) => !/^(?:Runtime 本帧工作内存|当前运行状态)/u.test(message.content))
      .map(({ role, content }) => ({ role, content }))
    assert.deepEqual(history.slice(0, prior.length), prior)
    prior = history
    if (f.calls === 2)
      firstRef = historyEntries(request).find((item) => item.origin === 'runtime-execution').ref.id
    if (f.calls > 1) {
      const entries = historyEntries(request)
      if (!discardedFrames)
        assert.equal(entries.find((item) => item.ref.id === firstRef).bodyIncluded, true)
      else
        assert.equal(
          entries.filter((item) => item.origin === 'runtime-execution').at(-1)?.bodyIncluded,
          true
        )
      assert(f.frames.at(-1).results.every((item) => item.remainingTurns === 'segment'))
    }
    if (f.calls === 72) yield* done(request)
    else {
      yield {
        type: 'text',
        text: block(
          request,
          'execute()',
          `import {output} from 'velaros';output({step:${f.calls}});`
        ),
      }
      yield finish
    }
  })
  // 用随真实出线增长的计量验证容量边界；固定 1000 token 的替身无法触发实际容量回收。
  f.model.limits = { contextTokens: 100000, inputTokens: 80000, outputTokens: 4000 }
  f.model.estimate = async (request) => ({
    tokens: Math.ceil(
      JSON.stringify({
        instructions: request.instructions,
        messages: modelRequestEncoder.messages(request),
      }).length / 4
    ),
    precision: 'exact',
    basis: 'deterministic serialized request size',
  })
  assertDone(await collect(f))
  assert.equal(f.calls, 72)
  assert(discardedFrames, 'capacity pressure must rebuild the current authoritative history')
  assert.equal((await f.programs.state()).leases.length, 0)
  assert.match((await f.programs.read(firstRef)).text, /"step":1/)
})
