import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ExecutionObservabilityLimits } from '../../../dist/act/runtime/contract/constants.js'
import {
  NativeObservationControlSchema,
  NativeObservationProgramSchema,
} from '../../../dist/act/runtime/contract/surface.js'
import { NativeTurnDecoder } from '../../../dist/act/runtime/impl/NativeTurnDecoder.js'
import { ScriptTurnDecoder } from '../../../dist/act/runtime/impl/ScriptTurnDecoder.js'
import {
  activeProtocolGuidance,
  memoryInstructions,
} from '../../../dist/act/runtime/utils/model-instructions.js'
import { nativeProtocolRules } from '../../../dist/act/runtime/utils/native-protocol.js'
import { protocolConfig, protocolRules } from '../../../dist/act/runtime/utils/script-protocol.js'
import { checkScriptSubmission } from '../../../dist/act/runtime/utils/script-submission.js'

import { createTestStorage } from './support/runtime-fixture.mjs'

const marker = '@@sParity'
const encode = (records) =>
  records
    .map(({ kind, code = '', options = {}, name, text, completion, message = '' }) =>
      kind === 'done'
        ? `${marker} done(${completion === undefined ? '' : JSON.stringify(completion)})\n${message}`
        : `${marker} ${kind}(${JSON.stringify(kind === 'blobs' ? name : options)})\n${kind === 'blobs' ? text : code}\n${marker}\n`
    )
    .join('')
const decode = (mode, records, config = {}, inputs = {}) => {
  const decoder =
    mode === 'text'
      ? new ScriptTurnDecoder(marker, config, inputs, () => true)
      : new NativeTurnDecoder(config, inputs)
  if (mode === 'text') {
    const wire = encode(records)
    // 刻意切开 Unicode、反斜线与控制头，验证真实增量边界。
    for (let at = 0; at < wire.length; at += 3) decoder.push(wire.slice(at, at + 3))
  } else
    for (const [
      index,
      { kind, code = '', options = {}, name, text, completion, message },
    ] of records.entries()) {
      const input =
        kind === 'blobs'
          ? { name, text }
          : kind === 'done'
            ? {
                ...(completion === undefined ? {} : { completion }),
                ...(message === undefined ? {} : { message }),
              }
            : { code, options }
      decoder.acceptTool({
        id: `call-${index}`,
        name: kind === 'execute' ? 'exec' : kind,
        input: JSON.parse(JSON.stringify(input)),
      })
    }
  const result = decoder.finish()
  return {
    message: result.message,
    done: result.done,
    completion: result.completion,
    submission: result.submission ?? { observe: undefined, executions: [] },
  }
}
const raw = '中文 👋\r\n`template ${x}` "double" \'single\' \\path\\x\n\\n\n'

test('both tool transports disclose the execution output page bounds', () => {
  const decoder = new NativeTurnDecoder({}, {}, () => true, true, 'en')
  const nativeDescription = decoder.response.tools.find((tool) => tool.name === 'exec').description
  const { pageChars, maxPageChars } = ExecutionObservabilityLimits
  const range = `limit defaults to ${pageChars} and accepts up to ${maxPageChars} UTF-16 characters`
  assert.ok(nativeDescription.includes(range))
  assert.ok(protocolRules({}, 'en').includes(range))
})

for (const mode of ['tools', 'text']) {
  test(`${mode}: a progress update and its action are accepted together without finishing`, () => {
    const decoder =
      mode === 'tools' ? new NativeTurnDecoder() : new ScriptTurnDecoder(marker, {}, {}, () => true)
    const progress = '两份数据的日期口径不同，我会核对跨月记录。'
    const code = '// 核对记录\nconsole.log(1)'
    decoder.push(progress + '\n')
    if (mode === 'tools') {
      decoder.acceptTool({ id: 'step', name: 'exec', input: { code } })
    } else {
      decoder.push(encode([{ kind: 'execute', code }]))
    }
    const result = decoder.finish()
    assert.equal(result.message.trim(), progress)
    assert.equal(result.done, false)
    assert.equal(result.submission.executions.length, 1)
    assert.equal(result.submission.executions[0].program.source, code)
  })

  for (const idle of [true, false]) {
    test(`${mode}: ordinary text survives without a control and ${idle ? 'requests validation' : 'waits for background work'}`, () => {
      const decoder =
        mode === 'tools'
          ? new NativeTurnDecoder({}, {}, () => idle)
          : new ScriptTurnDecoder(marker, {}, {}, () => idle)
      const text = '[报告](file:///tmp/report.xlsx)\n这是普通回复。'
      decoder.push(text)
      const result = decoder.finish()
      assert.equal(result.message, text)
      assert.equal(result.done, idle)
      assert.equal(result.completion, undefined)
      assert.equal(result.submission, undefined)
    })
  }
  test(`${mode}: an empty idle response is still invalid`, () => {
    const decoder =
      mode === 'tools' ? new NativeTurnDecoder() : new ScriptTurnDecoder(marker, {}, {}, () => true)
    decoder.push('  ')
    assert.throws(() => decoder.finish(), { code: 'SCRIPT_PROTOCOL' })
  })
}

test('native text does not legitimize an orphan blob call', () => {
  const decoder = new NativeTurnDecoder()
  decoder.push('Here is the output')
  decoder.acceptTool({ id: 'orphan', name: 'blobs', input: { name: 'content', text: 'data' } })
  assert.throws(() => decoder.finish(), { code: 'SCRIPT_PROTOCOL', message: /options\.blobs/ })
})

test('both transports keep duplicate execution code as a reference assertion', () => {
  const code = 'console.log(2)'
  const options = { sourceRef: 'draft-2', edits: [{ oldText: '1', newText: '2' }] }
  for (const mode of ['text', 'tools']) {
    const { submission } = decode(mode, [{ kind: 'execute', code, options }])
    assert.deepEqual(submission.executions[0], {
      program: { ...options, retainTurns: protocolConfig({}).defaultRetain },
      async: undefined,
      sourceAssertion: code,
    })
    assert.throws(() => decode(mode, [{ kind: 'observe', code, options }]), {
      code: 'SCRIPT_PROTOCOL',
    })
  }
})

test('internal model tools require a delivery even when the response contains ordinary text', () => {
  for (const decoder of [
    new NativeTurnDecoder({}, {}, () => true, false),
    new ScriptTurnDecoder(marker, {}, {}, () => true, false),
  ]) {
    decoder.push('I will organize the evidence.')
    assert.throws(() => decoder.finish(), { code: 'SCRIPT_PROTOCOL' })
  }
})

test('an old executable frame marker cannot become an implicit completed reply', () => {
  const decoder = new ScriptTurnDecoder('@@s87654321', {}, {}, () => true)
  decoder.push('@@s12345678 execute()\nconsole.log("stale");\n@@s12345678\n')
  assert.throws(() => decoder.finish(), /expired frame marker.*@@s87654321/)
})
const source = `import {input,blobs} from 'velaros:program'; console.log(input,blobs);\n// ${raw}`
const valid = [
  [
    {
      kind: 'execute',
      code: '',
      options: { control: { kind: 'read', executionId: 'known-job', cursor: 0, limit: 1000 } },
    },
  ],
  [{ kind: 'execute', code: '', options: { control: { kind: 'stop', executionId: 'known-job' } } }],
  [{ kind: 'execute', code: source, options: { async: true, timeoutMs: 4800000 } }],
  [{ kind: 'execute', code: '', options: { sourceRef: 'saved', timeoutMs: 5000 } }],
  [
    {
      kind: 'execute',
      code: source,
      options: { timeoutMs: 4800000 },
    },
  ],
  [{ kind: 'execute', code: source }],
  [
    { kind: 'blobs', name: 'literal', text: raw },
    { kind: 'observe', code: source, options: { inputRef: 'host:data', refresh: true } },
  ],
  [
    { kind: 'blobs', name: 'literal', text: raw },
    {
      kind: 'execute',
      code: source,
      options: {
        async: true,
        input: { key: raw },
        modules: { './nested.js': 'export default 4' },
      },
    },
  ],
  [{ kind: 'observe', options: { clear: true } }],
  [
    {
      kind: 'execute',
      options: {
        sourceRef: 'saved',
        edits: [{ oldText: 'a', newText: 'b', module: './nested.js' }],
      },
    },
  ],
  [{ kind: 'observe', options: { edits: [{ oldText: 'a', newText: 'b' }] } }],
  [
    {
      kind: 'observe',
      options: {
        snapshot: { provider: 'domain', plan: 'current', input: { tag: raw } },
        refresh: true,
      },
    },
  ],
  [
    {
      kind: 'execute',
      options: { input: [1, true, null, raw] },
      code: source,
    },
  ],
  [{ kind: 'done', completion: '检查通过', message: '完成\n验证结果' }],
  [
    { kind: 'execute', code: source },
    { kind: 'done', message: 'Done' },
  ],
]

test('execution timeout uses the same bounded scheduling contract in both transports', () => {
  for (const mode of ['tools', 'text']) {
    const result = decode(mode, [
      { kind: 'execute', code: source, options: { timeoutMs: 4800000 } },
    ])
    assert.equal(result.submission.executions[0].program.timeoutMs, 4800000)
    for (const timeoutMs of [0, -1, 1.5, 86400001, '5000', true, null])
      assert.throws(() => decode(mode, [{ kind: 'execute', code: source, options: { timeoutMs } }]))
    assert.throws(() =>
      decode(mode, [{ kind: 'observe', code: source, options: { timeoutMs: 5000 } }])
    )
    assert.throws(() =>
      decode(mode, [
        {
          kind: 'execute',
          code: JSON.stringify({ source, timeoutMs: 5000 }),
          options: { format: 'program' },
        },
      ])
    )
  }
})
for (const [index, records] of valid.entries())
  test(`both transports bind identical programs and completion (${index})`, () => {
    assert.deepEqual(
      decode('tools', records, {}, { data: { value: raw } }),
      decode('text', records, {}, { data: { value: raw } })
    )
  })
test('history selection is a one-shot observe input in both transports and host submissions', () => {
  for (const history of [
    { kind: 'list' },
    { kind: 'list', cursor: 'opaque-page', limit: 20 },
    { kind: 'read', snapshotId: 'snapshot' },
    { kind: 'read', snapshotId: 'snapshot', pointer: '/result/outputs/0', offset: 2, limit: 2048 },
  ]) {
    const expected = { observe: { history }, executions: [] }
    for (const mode of ['tools', 'text'])
      assert.deepEqual(
        decode(mode, [{ kind: 'observe', options: { history } }]).submission,
        expected
      )
    assert.doesNotThrow(() => checkScriptSubmission({ observe: { history } }))
  }
})

test('history rejects mixed program options, invalid ranges and unknown fields before dispatch', () => {
  const list = { kind: 'list' }
  const read = { kind: 'read', snapshotId: 'snapshot' }
  const invalid = [
    { history: { ...list, limit: 0 } },
    { history: { ...list, limit: 21 } },
    { history: { ...list, cursor: '' } },
    { history: { ...list, pointer: '/result' } },
    { history: { kind: 'compare' } },
    { history: { ...read, snapshotId: '' } },
    { history: { ...read, limit: 2049 } },
    { history: { ...read, offset: -1 } },
    { history: { ...read, offset: 0.5 } },
    { history: { ...read, pointer: 'x'.repeat(4097) } },
    { history: { ...read, cursor: 'other' } },
    ...[
      { snapshot: { provider: 'domain', plan: 'current', input: {} } },
      { refresh: false },
      { clear: true },
      { sourceRef: 'saved' },
      { edits: [{ oldText: 'a', newText: 'b' }] },
      { input: {} },
      { blobs: { value: 'text' } },
      { format: 'program' },
    ].map((fields) => ({ history: list, ...fields })),
  ]
  for (const options of invalid) {
    for (const mode of ['tools', 'text'])
      assert.throws(() => decode(mode, [{ kind: 'observe', options }]), { code: 'SCRIPT_PROTOCOL' })
    assert.throws(() => checkScriptSubmission({ observe: options }), { code: 'INPUT_SCHEMA' })
  }
  for (const mode of ['tools', 'text']) {
    for (const records of [
      [{ kind: 'observe', code: source, options: { history: list } }],
      [{ kind: 'execute', options: { history: list } }],
      [
        {
          kind: 'observe',
          code: JSON.stringify({ history: list }),
          options: { format: 'program' },
        },
      ],
      [
        { kind: 'blobs', name: 'extra', text: raw },
        { kind: 'observe', options: { history: list } },
      ],
    ])
      assert.throws(() => decode(mode, records), { code: 'SCRIPT_PROTOCOL' })
  }
})

test('native, text and host accept atomic mixed controls', () => {
  for (const observer of [
    { kind: 'observe', code: source },
    { kind: 'observe', options: { clear: true } },
    { kind: 'observe', options: { history: { kind: 'list' } } },
  ]) {
    const execution = { kind: 'execute', code: source }
    for (const records of [
      [observer, execution],
      [execution, observer],
    ]) {
      const text = decode('text', records).submission
      assert(Object.hasOwn(text, 'observe'))
      assert.equal(text.executions.length, 1)
      assert.equal(text.executions[0].program.source, source)
      if (Object.hasOwn(observer.options ?? {}, 'clear')) assert.equal(text.observe, null)
      else if (Object.hasOwn(observer.options ?? {}, 'history'))
        assert.deepEqual(text.observe, { history: { kind: 'list' } })
      else assert.equal(text.observe.source, source)
      assert.deepEqual(decode('tools', records).submission, text)
    }
  }
  for (const observe of [{ source }, { history: { kind: 'list' } }])
    assert.doesNotThrow(() => checkScriptSubmission({ observe, execute: { source } }))
  const mixed = decode(
    'text',
    [
      { kind: 'blobs', name: 'literal', text: raw },
      { kind: 'observe', code: source, options: { inputRef: 'host:data', refresh: true } },
      { kind: 'execute', code: source, options: { async: true } },
    ],
    {},
    { data: { value: raw } }
  ).submission
  assert.deepEqual(mixed.observe.input, { value: raw })
  assert.equal(mixed.observe.blobs.literal, raw)
  assert.equal(mixed.executions[0].program.blobs.literal, raw)
  assert.equal(mixed.executions[0].program.retainTurns, 'segment')
})

test('unavailable program observations keep history and clear controls in both transports', () => {
  const config = {
    observationPrograms: false,
    observationUnavailableReason: 'fixture read-only backend unavailable',
  }
  for (const mode of ['tools', 'text']) {
    assert.deepEqual(
      decode(mode, [{ kind: 'observe', options: { history: { kind: 'list' } } }], config)
        .submission,
      { observe: { history: { kind: 'list' } }, executions: [] }
    )
    assert.deepEqual(
      decode(mode, [{ kind: 'observe', options: { clear: true } }], config).submission,
      { observe: null, executions: [] }
    )
    for (const record of [
      { kind: 'observe', code: source },
      { kind: 'observe', options: { sourceRef: 'saved' } },
      { kind: 'observe', options: { sourceRef: 'saved', refresh: true } },
      {
        kind: 'observe',
        options: { snapshot: { provider: 'domain', plan: 'current', input: {} } },
      },
      { kind: 'observe', options: { history: { kind: 'list' }, clear: true } },
    ])
      assert.throws(() => decode(mode, [record], config), { code: 'SCRIPT_PROTOCOL' })
  }
  const observe = new NativeTurnDecoder(config).response.tools.find(
    (tool) => tool.name === 'observe'
  )
  assert.match(observe.description, /fixture read-only backend unavailable/)
  assert.deepEqual(observe.schema, NativeObservationControlSchema)
  const clearAndExecute = [
    { kind: 'observe', options: { clear: true } },
    { kind: 'execute', code: source },
  ]
  assert.equal(decode('text', clearAndExecute, config).submission.observe, null)
  assert.deepEqual(
    decode('tools', clearAndExecute, config).submission,
    decode('text', clearAndExecute, config).submission
  )
  assert.throws(() => protocolConfig({ allowed: ['execute', 'next'] }), { code: 'SCRIPT_PROTOCOL' })
  assert.throws(() => protocolConfig({ observationPrograms: 'yes' }), { code: 'SCRIPT_PROTOCOL' })
  assert.throws(() => protocolConfig({ observationUnavailableReason: false }), {
    code: 'SCRIPT_PROTOCOL',
  })
})

const invalid = [
  [{ kind: 'execute', code: 'console.log(1)', options: { inputRef: 'host:missing' } }],
  [{ kind: 'execute', code: source, options: { sourceRef: 'saved' } }],
  [{ kind: 'execute', code: source, options: { retain: 0 } }],
  [{ kind: 'execute', code: source, options: { async: 'yes' } }],
  [{ kind: 'observe', code: source, options: { async: false } }],
  [{ kind: 'observe', code: source, options: { clear: true } }],
  [
    { kind: 'observe', code: source },
    { kind: 'observe', code: source },
  ],
  [
    { kind: 'blobs', name: 'same', text: raw },
    { kind: 'blobs', name: 'same', text: 'other' },
    { kind: 'execute', code: source },
  ],
  [
    { kind: 'blobs', name: 'same', text: raw },
    { kind: 'execute', code: source, options: { blobs: { same: 'other' } } },
  ],
  [{ kind: 'done', completion: '' }],
  [{ kind: 'done' }, { kind: 'execute', code: source }],
  [{ kind: 'execute', code: source, options: { input: {}, inputRef: 'host:data' } }],
]
for (const [index, records] of invalid.entries())
  test(`both transports reject the whole invalid response (${index})`, () => {
    for (const mode of ['tools', 'text'])
      assert.throws(() => decode(mode, records, {}, { data: {} }), { code: 'SCRIPT_PROTOCOL' })
  })
test('transport selection validates explicit values and allowed controls are enforced', () => {
  assert.equal(protocolConfig({ transport: 'text' }).transport, 'text')
  assert.equal(protocolConfig({ transport: 'tools' }).transport, 'tools')
  assert.throws(() => protocolConfig({ transport: 'guess' }), { code: 'SCRIPT_PROTOCOL' })
  for (const mode of ['tools', 'text'])
    assert.throws(
      () => decode(mode, [{ kind: 'observe', code: source }], { allowed: ['execute', 'done'] }),
      { code: 'SCRIPT_PROTOCOL' }
    )
  const decoder = new NativeTurnDecoder({ allowed: ['observe', 'done'] })
  assert.deepEqual(
    decoder.response.tools.map(({ name }) => name),
    ['observe', 'done']
  )
})
test('plain replies enter completion validation, tool identities stay unique, and reset drops rejected work', () => {
  const decoder = new NativeTurnDecoder()
  decoder.push('Only progress')
  assert.deepEqual(decoder.finish(), {
    message: 'Only progress',
    done: true,
    completion: undefined,
    submission: undefined,
    events: [],
  })
  decoder.reset()
  decoder.acceptTool({ id: 'one', name: 'exec', input: { code: source } })
  assert.throws(() => decoder.acceptTool({ id: 'one', name: 'exec', input: { code: source } }), {
    code: 'SCRIPT_PROTOCOL',
  })
  decoder.reset()
  decoder.acceptTool({
    id: 'final',
    name: 'done',
    input: { message: 'Verified', completion: 'tests passed' },
  })
  assert.equal(decoder.finish().message, 'Verified')
})

test('native preview and accepted text share one final reply regardless of channel order', () => {
  for (const toolFirst of [true, false]) {
    const decoder = new NativeTurnDecoder()
    for (const [body, message, expected] of [
      ['A\nA', 'A\nA', 'A\nA'],
      ['A\n', ' A ', 'A\n'],
      ['A', 'AB', 'A\nAB'],
      ['', 'only message', 'only message'],
    ]) {
      decoder.reset()
      const done = () => decoder.acceptTool({ id: 'd', name: 'done', input: { message } })
      const previews = toolFirst ? [...done()] : []
      for (const chunk of body) previews.push(...decoder.push(chunk))
      if (!toolFirst) previews.push(...done())
      const result = decoder.finish()
      assert.equal([...previews, ...result.events].map((e) => e.text).join(''), expected)
      assert.equal(result.message, expected)
    }
  }
})

test('native completion requires a visible reply while internal deliveries may remain silent', () => {
  const completion = 'The execution receipts confirm the requested work is complete.'
  for (const message of [undefined, '', ' \n\t ']) {
    const decoder = new NativeTurnDecoder()
    decoder.acceptTool({
      id: 'done',
      name: 'done',
      input: { completion, ...(message === undefined ? {} : { message }) },
    })
    assert.throws(() => decoder.finish(), {
      code: 'SCRIPT_PROTOCOL',
      message: /missing a user reply/,
    })
    decoder.reset()
    decoder.acceptTool({
      id: 'repaired',
      name: 'done',
      input: { completion, message: 'The UART example passed verification.' },
    })
    assert.equal(decoder.finish().message, 'The UART example passed verification.')
  }
  for (const textFirst of [true, false]) {
    const decoder = new NativeTurnDecoder()
    if (textFirst) decoder.push('Verified result.')
    decoder.acceptTool({ id: 'done', name: 'done', input: { completion } })
    if (!textFirst) decoder.push('Verified result.')
    assert.equal(decoder.finish().message, 'Verified result.')
  }
  const internal = new NativeTurnDecoder({}, {}, () => true, false)
  internal.acceptTool({ id: 'done', name: 'done', input: { completion } })
  assert.equal(internal.finish().done, true)
})

test('native silent completion repairs the reply without replaying completed work', async (t) => {
  const { createTestRuntime: createRuntime } = await import('./support/runtime-fixture.mjs')
  const { localContextStorage } = await import('@velaros-ai/context/node')
  const { modelText } = await import('./support/model-turn.mjs')
  for (const repair of [true, false]) {
    await t.test(repair ? 'reply repaired' : 'repair exhausted', async (t) => {
      const storage = localContextStorage({ path: ':memory:' })
      let writes = 0
      let calls = 0
      const runtime = await createRuntime({
        storage,
        context: { maintenance: false },
        protocol: { transport: 'tools' },
        modules: [
          {
            binding: {
              moduleId: 'test:delivery',
              instanceId: 'one',
              generation: 1,
              schemaRevision: '1',
            },
            summary: 'Delivery fixture',
            operations: {
              write: {
                summary: 'Write once',
                input: { type: 'null' },
                output: { type: 'null' },
                effects: 'write',
                run: () => {
                  writes++
                  return null
                },
              },
            },
          },
        ],
        model: {
          id: 'silent-completion',
          nativeTools: true,
          limits: { contextTokens: 128000, inputTokens: 100000, outputTokens: 4000 },
          estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
          async *stream(request) {
            calls++
            if (calls > 2) assert.match(modelText(request), /完成声明缺少用户答复/)
            if (calls === 1) yield { type: 'text', text: 'I will execute the requested work.' }
            yield {
              type: 'tool-call',
              value:
                calls === 1
                  ? {
                      id: 'write-once',
                      name: 'exec',
                      input: { code: "import {write} from 'test:delivery'; await write(null);" },
                    }
                  : {
                      id: `done-${calls}`,
                      name: 'done',
                      input: {
                        completion: 'The requested write succeeded.',
                        ...(repair && calls > 2
                          ? { message: 'The work is complete and verified.' }
                          : {}),
                      },
                    },
            }
            yield { type: 'finish', reason: 'stop' }
          },
        },
      })
      t.after(async () => {
        await runtime.close()
        await storage.close()
      })
      const session = await runtime.openSession('root')
      const events = await Array.fromAsync(session.submit('Write once, then report the result'))
      assert.equal(writes, 1, JSON.stringify(events))
      assert.equal(calls, repair ? 3 : 4)
      assert.equal(events.at(-1).status, repair ? 'completed' : 'failed', JSON.stringify(events))
      const accepted = events.filter((event) => event.type === 'accepted')
      assert.equal(accepted.length, repair ? 2 : 1)
      if (repair) assert.equal(accepted.at(-1).text, 'The work is complete and verified.')
      assert.equal(events.filter((event) => event.type === 'completion').length, repair ? 1 : 0)
    })
  }
})

test('INV-88 real Node sessions observe, execute on separate turns, pair receipts and switch transports', {
  skip:
    process.platform !== 'darwin' && process.platform !== 'linux'
      ? 'Successful observation receipts require the default read-only process backend.'
      : false,
}, async (t) => {
  const { mkdtemp, mkdir, writeFile, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createTestRuntime: createRuntime } = await import('./support/runtime-fixture.mjs')
  const { createNodeExecutionEnvironment } = await import('../../../dist/act/runtime/node.js')
  const { createLocalShellHost } = await import('../../../dist/execution/local.js')
  const { modelText } = await import('./support/model-turn.mjs')
  const root = await mkdtemp(join(tmpdir(), 'protocol-parity-'))
  const cwd = join(root, 'work')
  await mkdir(cwd)
  const host = createLocalShellHost({ cwd })
  t.after(async () => {
    await host.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const node = createNodeExecutionEnvironment({ cwd, directory: join(root, 'runs'), host })
  for (const transport of ['text', 'tools', 'text']) {
    await writeFile(join(cwd, 'state.txt'), 'before-change')
    let round = 0
    const model = {
      id: 'parity',
      nativeTools: true,
      limits: { contextTokens: 128000, inputTokens: 100000, outputTokens: 4000 },
      estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
      async *stream(request) {
        assert.equal(request.response.type, transport === 'text' ? 'text' : 'tools')
        round++
        let records
        if (round === 1)
          records = [
            {
              kind: 'observe',
              code: "import {readFile} from 'node:fs/promises'; console.log('observed:'+await readFile('state.txt','utf8'))",
            },
          ]
        else if (round === 2) {
          assert.match(modelText(request), /observed:before-change/)
          records = [
            { kind: 'blobs', name: 'next', text: 'after-change' },
            {
              kind: 'execute',
              code: "import {writeFile} from 'node:fs/promises'; import {blobs} from 'velaros:program'; await writeFile('state.txt',blobs.next); console.log('updated')",
            },
          ]
        } else {
          assert.equal(round, 3)
          assert.match(modelText(request), /observed:after-change/)
          if (transport === 'tools') {
            const exchange = request.history.findLast((item) =>
              item.toolExchange?.calls.some((call) => call.name === 'exec')
            ).toolExchange
            assert.equal(exchange.results[0].name, 'blobs')
            assert.equal(exchange.results[1].name, 'exec')
            assert(exchange.results[1].output.resultRef)
          }
          records = [{ kind: 'done', message: 'Verified' }]
        }
        if (transport === 'text') {
          const frame = request.protocol.match(
            /(?:当前帧标记：|Current frame marker: )(@@\w+)[。.]/
          )[1]
          yield { type: 'text', text: encode(records).replaceAll(marker, frame) }
        } else
          for (const [index, record] of records.entries()) {
            const { kind, code = '', options = {}, name, text, message } = record
            yield {
              type: 'tool-call',
              value: {
                id: `${round}-${index}`,
                name: kind === 'execute' ? 'exec' : kind,
                input:
                  kind === 'blobs'
                    ? { name, text }
                    : kind === 'done'
                      ? { message }
                      : { code, options },
              },
            }
          }
        yield { type: 'finish', reason: 'stop' }
      },
    }
    const runtime = await createRuntime(
      {
        storage: await createTestStorage(join(root, 'state')),
        node,
        model,
        protocol: { transport },
        context: { maintenance: false },
      },
      { cwd }
    )
    try {
      const session = await runtime.openSession('same-session')
      const events = []
      for await (const event of session.submit('Track state and change it')) events.push(event)
      assert.equal(
        events.filter((event) => event.type === 'error').length,
        0,
        JSON.stringify(events)
      )
      assert.equal(events.at(-1).status, 'completed', JSON.stringify(events))
      assert.equal(await readFile(join(cwd, 'state.txt'), 'utf8'), 'after-change')
    } finally {
      await runtime.close()
    }
  }
})

test('explicit tools rejects unsupported drivers and omitted transport falls back to text', async (t) => {
  const { localContextStorage } = await import('@velaros-ai/context/node')
  const { createTestRuntime: createRuntime } = await import('./support/runtime-fixture.mjs')
  for (const transport of [undefined, 'tools']) {
    const runtime = await createRuntime({
      storage: localContextStorage({ path: ':memory:' }),

      context: { maintenance: false },
      ...(transport ? { protocol: { transport } } : {}),
      model: {
        id: 'text-only',
        nativeTools: false,
        limits: { contextTokens: 128000, inputTokens: 100000, outputTokens: 4000 },
        estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
        async *stream(request) {
          assert.equal(request.response.type, 'text')
          const tag = request.protocol.match(
            /(?:当前帧标记：|Current frame marker: )(@@\w+)[。.]/
          )[1]
          yield { type: 'text', text: `${tag} done()\nVerified` }
          yield { type: 'finish', reason: 'stop' }
        },
      },
    })
    t.after(() => runtime.close())
    if (transport) await assert.rejects(runtime.openSession('s'), { code: 'UNAVAILABLE' })
    else {
      const session = await runtime.openSession('s')
      const events = await Array.fromAsync(session.submit('Answer'))
      assert.equal(events.at(-1).status, 'completed', JSON.stringify(events))
    }
  }
})

test('native observation and execution expose only their own options', () => {
  const decoder = new NativeTurnDecoder()
  const options = (name) => {
    const schema = decoder.response.tools.find((tool) => tool.name === name).schema
    assert.equal(schema.properties.options.type, 'object')
    assert.equal(schema.properties.options.$ref, undefined)
    return schema.properties.options.properties
  }
  const observation = options('observe')
  const execution = options('exec')
  assert.equal(observation.async, undefined)
  assert.equal(observation.retain, undefined)
  assert.equal(observation.clear.const, true)
  assert(observation.snapshot && observation.refresh)
  assert(execution.async)
  for (const key of ['retain', 'format', 'language', 'inputRef'])
    assert.equal(execution[key], undefined)
  const execDescription = (instance) =>
    instance.response.tools.find((tool) => tool.name === 'exec').description
  assert.doesNotMatch(execDescription(decoder), /options\.language/)
  const bash = new NativeTurnDecoder({ interpreters: ['bash'] })
  assert.match(execDescription(bash), /options\.language/)
  const py = new NativeTurnDecoder({ python: true })
  assert.doesNotMatch(execDescription(py), /bash/)
  assert.match(execDescription(bash), /"language":"bash".*"code":/)
  for (const multi of [py, bash]) {
    const exec = multi.response.tools.find((tool) => tool.name === 'exec')
    assert.deepEqual(Object.keys(exec.schema.properties), ['options', 'code'])
    assert.deepEqual(exec.schema.required, ['code'])
  }
  assert(
    py.response.tools.find((t) => t.name === 'exec').schema.properties.options.properties.language
  )
  for (const key of ['snapshot', 'refresh', 'clear']) assert.equal(execution[key], undefined)
  assert.equal(NativeObservationControlSchema.properties.options.type, 'object')
})

test('native program tools unwrap quoted options once and still validate the decoded object', () => {
  const options = { timeoutMs: 60000, blobs: { content: raw }, input: '{"keep":"this string"}' }
  assert.deepEqual(
    decode('tools', [{ kind: 'execute', code: source, options: JSON.stringify(options) }]),
    decode('tools', [{ kind: 'execute', code: source, options }])
  )

  for (const observationPrograms of [true, false]) {
    const result = decode('tools', [{ kind: 'observe', options: '{"clear":true}' }], {
      observationPrograms,
    })
    assert.equal(result.submission.observe, null)
  }

  for (const options of ['{', 'null', '[]', 'true', JSON.stringify('{"timeoutMs":60000}')])
    assert.throws(
      () => decode('tools', [{ kind: 'execute', code: source, options }]),
      /options must be a JSON object/
    )
  for (const options of ['{"timeoutMs":"60000"}', '{"unexpected":true}', '{"blobs":[]}'])
    assert.throws(
      () => decode('tools', [{ kind: 'execute', code: source, options }]),
      /Arguments for exec do not match its tool schema/
    )
  assert.throws(() =>
    decode('tools', [
      { kind: 'execute', code: source, options: '{"control":{"kind":"read","executionId":"job"}}' },
    ])
  )
})

test('native raw-text guidance produces self-contained executable calls for scoped names', () => {
  for (const kind of ['execute', 'observe']) {
    const options = { allowed: [kind], names: { [kind]: 'work' } }
    const rules = nativeProtocolRules(options, 'zh')
    assert.match(rules, /大段或多行 oldText\/newText 放 options\.blobs/)
    const example = JSON.parse(rules.match(/原文示例：(\{[^\n]+\})。/u)[1])
    example.options.blobs.content = raw
    const decoder = new NativeTurnDecoder(options)
    decoder.acceptTool({ id: 'raw-text', name: 'work', input: example })
    const submission = decoder.finish().submission
    const program = kind === 'execute' ? submission.executions[0].program : submission.observe
    assert.equal(program.blobs.content, raw)
    assert.match(program.source, /import \{blobs\} from "velaros:program"\nconsole\.log/)
  }
})

test('a standalone blob rejection tells the model how to resubmit the full input', () => {
  const decoder = new NativeTurnDecoder({ names: { execute: 'run', blobs: 'literal' } })
  decoder.acceptTool({ id: 'raw', name: 'literal', input: { name: 'content', text: raw } })
  assert.throws(
    () => decoder.finish(),
    (error) => {
      assert.equal(error.code, 'SCRIPT_PROTOCOL')
      assert.match(error.message, /options\.blobs/)
      assert.match(error.message, /submit it with the program that uses it/)
      assert.match(error.message, /run/)
      return true
    }
  )
  decoder.reset()
  decoder.acceptTool({
    id: 'fixed',
    name: 'run',
    input: { code: source, options: { blobs: { content: raw } } },
  })
  assert.equal(decoder.finish().submission.executions[0].program.blobs.content, raw)
})

test('snapshot instructions follow the session provider list without losing refresh or history', () => {
  for (const language of ['zh', 'en']) {
    for (const rules of [nativeProtocolRules, protocolRules]) {
      const options = { allowed: ['observe'] }
      assert.match(rules(options, language, true), /snapshot:\{provider/)
      assert.doesNotMatch(rules(options, language, false), /snapshot:\{provider/)
      assert.match(rules(options, language, false), /refresh/)
      assert.match(rules(options, language, false), /history/)
    }
  }
})

test('protocol details follow active objects, permissions and transport in both languages', () => {
  for (const language of ['zh', 'en'])
    for (const native of [true, false]) {
      const active = { native, jobs: true, plan: true, observation: true, history: true }
      const help = (options, state) =>
        activeProtocolGuidance(protocolConfig(options), language, state)
      assert.deepEqual(help({}, { native }), [])
      assert.deepEqual(help({ allowed: ['done'] }, active), [])
      const enabled = help({ names: { observe: 'watch' } }, active)
      assert.equal(enabled.length, 4)
      const guide = enabled.map((x) => x.guidance).join(' ')
      assert.match(guide, /work\.ready/)
      assert.match(guide, /waitMs/)
      assert.match(guide, /pointer/)
      assert.match(guide, /watch/)
      assert.match(guide, native ? /"edits":/ : /watch\(\{edits:/)
      const limited = help({ allowed: ['observe'], observationPrograms: false }, active)
      assert.deepEqual(
        limited.map((x) => x.id),
        ['platform/protocol-history']
      )
      assert.doesNotMatch(limited[0].guidance, /refresh|edits/)
    }
})

test('memory instructions name only authorized scopes and distinguish mixed stores', () => {
  for (const language of ['zh', 'en']) {
    assert.deepEqual(memoryInstructions(undefined, language), [])
    const single = memoryInstructions({ scopes: { user: {} } }, language)
    assert.equal(single.length, 1)
    assert.match(single[0], /user/)
    assert.doesNotMatch(single[0], /project|person\s*\(/)
    const mixed = memoryInstructions({ scopes: { person: {}, project: {} } }, language)
    assert.equal(mixed.length, 2)
    assert.match(mixed[0], /project.*person/)
    assert.doesNotMatch(mixed[0], /user/)
  }
})

test('final answers do not advertise unavailable tools or host input bindings', () => {
  for (const language of ['zh', 'en']) {
    const decoder = new NativeTurnDecoder(
      { allowed: ['done'], names: { done: 'finish' } },
      { hidden: 1 },
      () => true,
      true,
      language
    )
    assert.match(decoder.instructions, /finish/)
    assert.doesNotMatch(decoder.instructions, /host:hidden|inputRef|call  directly|调用 ，/)
  }
})

test('native observation examples are valid calls and respect scoped tool names', () => {
  const options = { allowed: ['observe', 'done'], names: { observe: 'watch', done: 'finish' } }
  const rules = nativeProtocolRules(options, 'zh')
  assert.doesNotMatch(rules, /控制头|空段|闭合|@@|options\.async|options\.retain|blobs 用|\bexec\b/)
  assert.match(rules, /options\.blobs/)
  assert.match(rules, /watch.*整体替换当前观察/)
  assert.doesNotMatch(rules, /局部修改参数|强制刷新参数/)
  const details = activeProtocolGuidance(protocolConfig(options), 'zh', {
    native: true,
    observation: true,
  })
  const examples = [
    ...[rules, details[0].guidance].join('\n').matchAll(/参数[：:]\s*(\{[^\n]+\})[；。]/gu),
  ].map((match) => JSON.parse(match[1]))
  assert.equal(examples.length, 3)
  for (const [index, input] of examples.entries()) {
    const decoder = new NativeTurnDecoder(options)
    decoder.acceptTool({ id: `example-${index}`, name: 'watch', input })
    const result = decoder.finish()
    assert.notEqual(result.submission.observe, undefined)
    if (input.options.clear) assert.equal(result.submission.observe, null)
    else if (input.options.edits)
      assert.deepEqual(result.submission.observe.edits, input.options.edits)
    else assert.equal(result.submission.observe.refresh, true)
  }
  const invalid = new NativeTurnDecoder(options)
  invalid.acceptTool({
    id: 'invalid-clear',
    name: 'watch',
    input: { code: 'console.log(1)', options: { clear: true } },
  })
  assert.throws(
    () => invalid.finish(),
    (error) => {
      assert.equal(error.code, 'SCRIPT_PROTOCOL')
      assert.match(error.message, /clear:true.*空源码/)
      assert.doesNotMatch(error.message, /控制头|空段|闭合|@@/)
      return true
    }
  )
})

test('actual requests carry only their selected transport syntax with scoped names', async (t) => {
  const { mkdir, mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createTestRuntime: createRuntime } = await import('./support/runtime-fixture.mjs')
  const root = await mkdtemp(join(tmpdir(), 'protocol-prompts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  const instructions = new Map()
  for (const transport of ['tools', 'text']) {
    let support
    let nativeRound = 0
    const runtime = await createRuntime(
      {
        storage: await createTestStorage(join(root, transport)),
        context: { maintenance: false },
        protocol: {
          transport,
          names: { execute: 'run', observe: 'watch', blobs: 'literal', done: 'finish' },
        },
        model: {
          id: 'protocol-instruction-fixture',
          nativeTools: true,
          limits: { contextTokens: 128000, inputTokens: 100000, outputTokens: 4000 },
          estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
          async *stream(request) {
            assert(support, 'The real runner support query must precede model dispatch')
            instructions.set(transport, request.instructions)
            assert.doesNotMatch(
              request.instructions,
              /snapshotPlans|options\.snapshot\b|snapshot:\{provider/
            )
            assert.match(request.instructions, /完整响应全部校验后才执行/)
            assert.match(request.instructions, /大段原文用 blobs/)
            assert.doesNotMatch(request.instructions, /禁止压成一行|String\.raw 不阻止插值/)
            assert.match(request.instructions, /编辑前核对原文是否截断/)
            assert.match(request.instructions, /suggestedEdits.*draftRef.*sourceRef/)
            assert.match(request.instructions, /import \{blobs\} from "velaros:program"/)
            if (transport === 'tools') {
              assert.equal(request.response.type, 'tools')
              const tool = request.response.tools.find((item) => item.name === 'watch')
              assert.deepEqual(
                tool.schema,
                support.available ? NativeObservationProgramSchema : NativeObservationControlSchema
              )
              if (support.available) assert.match(tool.description, /登记.*只读观察/)
              else {
                assert.match(tool.description, /只读源码不可用/)
                assert(tool.description.includes(support.reason ?? '宿主未声明只读程序约束支持'))
              }
              assert.match(
                request.instructions,
                /watch 退订参数：\{"code":"","options":\{"clear":true\}\}/
              )
              assert.match(request.instructions, /options\.sourceRef/)
              assert.match(request.instructions, /literal 用 name\/text/)
              assert.match(request.instructions, /options 直接传 JSON 对象/)
              assert.doesNotMatch(
                request.instructions + request.compiledPrompt + request.protocol,
                /控制头|源码段|空段|闭合标记|当前帧标记|@@s/
              )
              nativeRound += 1
              if (nativeRound === 1) {
                yield {
                  type: 'tool-call',
                  value: {
                    id: 'run',
                    name: 'run',
                    input: { code: 'console.log(1)', options: '{"timeoutMs":60000}' },
                  },
                }
              } else {
                const exchange = request.history.findLast((item) =>
                  item.toolExchange?.calls.some((call) => call.name === 'run')
                )?.toolExchange
                assert(exchange?.results[0].output.resultRef)
                yield {
                  type: 'tool-call',
                  value: { id: 'done', name: 'finish', input: { message: 'Checked' } },
                }
              }
            } else {
              assert.equal(request.response.type, 'text')
              if (support.available)
                assert.match(request.instructions, /空段 watch\(\{clear:true\}\) 退订/)
              else {
                assert.match(
                  request.instructions,
                  /watch 当前只支持空段 history 选择或 watch\(\{clear:true\}\) 退订/
                )
                const reason = support.reason ?? '宿主未声明只读程序约束支持'
                assert(request.instructions.includes(reason))
                assert.equal(
                  request.instructions.indexOf(reason),
                  request.instructions.lastIndexOf(reason)
                )
              }
              assert.match(request.instructions, /literal\("名称"\) 段保留原文/)
              assert.match(request.instructions, /blobs\["名称"\] 读原文/)
              assert.doesNotMatch(
                request.instructions,
                /JSON Schema|工具 Schema|options\.sourceRef|"code":""/
              )
              const tag = request.protocol.match(
                /(?:当前帧标记：|Current frame marker: )(@@\w+)[。.]/
              )[1]
              assert(request.protocol.includes(`${tag} run()`))
              yield { type: 'text', text: `${tag} finish()\nChecked` }
            }
            yield { type: 'finish', reason: 'stop' }
          },
        },
      },
      { cwd: workspace }
    )
    try {
      const session = await runtime.openSession('s')
      support = session.executionRunner.observationSupport()
      const events = await Array.fromAsync(session.submit('Explain the supported protocol.'))
      assert.equal(events.at(-1).status, 'completed', JSON.stringify(events))
      assert.equal(events.filter((event) => event.type === 'error').length, 0)
      if (transport === 'tools') assert.equal(nativeRound, 2)
    } finally {
      await runtime.close()
    }
  }
  assert.notEqual(instructions.get('tools'), instructions.get('text'))
})

for (const mode of ['tools', 'text']) {
  test(`${mode} execution control cannot carry arbitrary source or an unsupported operation`, () => {
    for (const record of [
      {
        kind: 'execute',
        code: 'console.log("injected")',
        options: { control: { kind: 'read', executionId: 'job' } },
      },
      { kind: 'execute', code: '', options: { control: { kind: 'eval', executionId: 'job' } } },
      {
        kind: 'execute',
        code: '',
        options: {
          control: { kind: 'read', executionId: 'job' },
          modules: { './extra.js': 'console.log("injected")' },
        },
      },
      {
        kind: 'execute',
        code: '',
        options: { control: { kind: 'stop', executionId: 'job' }, async: true },
      },
      { kind: 'observe', code: '', options: { control: { kind: 'read', executionId: 'job' } } },
    ])
      assert.throws(() => decode(mode, [record]))
  })
}

test('native inline blobs emit distinct cards without changing execution scope or positions', () => {
  const decoder = new NativeTurnDecoder()
  const events = []
  for (const [id, name] of ['exec', 'exec', 'exec'].entries()) {
    events.push(
      ...decoder.acceptTool({
        id: String(id),
        name,
        input: {
          code: source,
          options: { blobs: { literal: raw, empty: '' } },
        },
      })
    )
  }
  const starts = events.filter((event) => event.phase === 'start')
  assert.deepEqual(
    starts.map((event) => event.kind),
    ['blobs', 'blobs', 'execute', 'blobs', 'blobs', 'execute', 'blobs', 'blobs', 'execute']
  )
  assert.equal(new Set(starts.map((event) => event.index)).size, 9)
  assert.deepEqual(
    events
      .filter((event) => event.kind === 'blobs' && event.phase === 'delta')
      .map((event) => event.text),
    [raw, '', raw, '', raw, '']
  )
  assert.equal(decoder.finish().submission.executions.length, 3)
  decoder.reset()
  assert.equal(
    decoder.acceptTool({ id: 'reset', name: 'exec', input: { code: source } })[0].index,
    0
  )
})

test('blob previews retain field names for native standalone, inline and text declarations', () => {
  const native = new NativeTurnDecoder({}, {})
  const standalone = native.acceptTool({
    id: 'blob',
    name: 'blobs',
    input: { name: 'document', text: raw },
  })
  assert.equal(standalone.find((e) => e.phase === 'start').blobName, 'document')
  const inline = native.acceptTool({
    id: 'exec',
    name: 'exec',
    input: { code: '', options: { blobs: { patch: raw } } },
  })
  assert.equal(inline.find((e) => e.kind === 'blobs' && e.phase === 'start').blobName, 'patch')
  assert.equal(inline.find((e) => e.kind === 'blobs' && e.phase === 'delta').text, raw)
  const text = new ScriptTurnDecoder(marker, {}, {}, () => true)
  const events = text.push(encode([{ kind: 'blobs', name: 'document', text: raw }]))
  assert.equal(events.find((e) => e.phase === 'start').blobName, 'document')
})

test('native plan-only updates preserve the plan without a program preview or execution', () => {
  const native = new NativeTurnDecoder()
  const plan = [{ title: 'Verify', status: 'done' }]
  assert.deepEqual(
    native.acceptTool({ id: 'plan', name: 'exec', input: { code: '', options: { plan } } }),
    []
  )
  const { submission } = native.finish()
  assert.deepEqual(submission.plan, plan)
  assert.deepEqual(submission.executions, [])
})

test('non-blob previews keep blobName absent in both transports', () => {
  const native = new NativeTurnDecoder()
  const nativeEvents = native.acceptTool({ id: 'exec', name: 'exec', input: { code: source } })
  const text = new ScriptTurnDecoder(marker, {}, {}, () => true)
  const textEvents = text.push(encode([{ kind: 'execute', code: source }]))
  for (const events of [nativeEvents, textEvents]) {
    assert(events.some((event) => event.phase === 'start'))
    for (const event of events) assert.equal(Object.hasOwn(event, 'blobName'), false)
  }
})

test('native tool schemas have only reachable definitions and every nested reference resolves', () => {
  for (const options of [{}, { observationPrograms: false }]) {
    const decoder = new NativeTurnDecoder(options)
    for (const { schema } of decoder.response.tools) {
      const { definitions = {}, ...root } = schema
      const seen = new Set()
      function visit(value) {
        if (!value || typeof value !== 'object') return
        if (value.$ref) {
          const key = value.$ref.split('/').at(-1)
          assert.ok(Object.hasOwn(definitions, key))
          if (seen.has(key)) return
          seen.add(key)
          visit(definitions[key])
        }
        Object.values(value).forEach(visit)
      }
      visit(root)
      assert.deepEqual([...seen].sort(), Object.keys(definitions).sort())
    }
  }
})

test('work tree dependencies share ordered, acyclic validation across transports', () => {
  const first = { title: 'Build', status: 'pending' }
  const second = { title: 'Ship', status: 'pending', after: [1], waitFor: ['build'] }
  for (const mode of ['native', 'text']) {
    const check = (plan) => decode(mode, [{ kind: 'execute', options: { plan } }])
    assert.doesNotThrow(() => check([first, second]))
    for (const step of [
      { after: [2] },
      { after: [0] },
      { after: [1, 1] },
      { after: [1.1] },
      { waitFor: [''] },
      { status: 'done' },
    ])
      assert.throws(() => check([first, { ...second, ...step }]))
  }
})
test('work tree recomputes readiness after recovery and keeps incomplete deliveries blocked', async () => {
  const { projectWork } = await import('../../../dist/act/runtime/utils/work-tree.js')
  const taskId = 't'
  const plan = {
    taskId,
    steps: [
      { title: 'Build', status: 'done', waitFor: ['b'] },
      { title: 'Test', status: 'pending', after: [1], waitFor: ['a'] },
    ],
  }
  const delivered = {
    id: 'a',
    parentTaskId: taskId,
    status: 'completed',
    result: { id: 'r' },
    delivery: { status: 'completed' },
  }
  const jobs = [{ executionId: 'b', status: 'succeeded', resultRef: 'r' }]
  const read = (job, child) => projectWork(structuredClone(plan), taskId, [job], [child])
  assert.deepEqual(read(jobs[0], delivered), {
    ready: [2],
    blocked: {},
    focus: { step: 2, action: 'verify' },
  })
  assert.deepEqual(read({ ...jobs[0], status: 'unknown' }, delivered).blocked, {
    1: ['review:b'],
    2: [1],
  })
  assert.deepEqual(read(jobs[0], { ...delivered, pending: [{}] }).blocked, { 2: ['reply:a'] })
  assert.deepEqual(read(jobs[0], { ...delivered, delivery: { status: 'partial' } }).blocked, {
    2: ['review:a'],
  })
  assert.deepEqual(read(jobs[0], { ...delivered, parentTaskId: 'old' }).blocked, {
    2: ['missing:a'],
  })
  assert.equal(projectWork(plan, 'next', jobs, [delivered]), undefined)
  assert.deepEqual(projectWork(plan, taskId, [], [delivered], jobs), {
    ready: [2],
    blocked: {},
    focus: { step: 2, action: 'verify' },
    evidence: { b: 'r' },
  })
})

test('work tree prioritizes live replies and incomplete deliveries without requiring plan maintenance', async () => {
  const { projectWork } = await import('../../../dist/act/runtime/utils/work-tree.js')
  const child = {
    id: 'worker',
    parentTaskId: 't',
    status: 'completed',
    result: { id: 'result' },
    delivery: { status: 'partial' },
  }
  const waiting = { executionId: 'running', status: 'running' }
  const failure = { executionId: 'bad', status: 'failed', resultRef: 'a' }
  const success = { executionId: 'fix', status: 'succeeded', resultRef: 'b' }
  const foreign = { ...child, parentTaskId: 'other' }
  const live = (jobs, children, plan) => projectWork(plan, 't', jobs, children)
  assert.equal(live([success], [foreign]), undefined)
  assert.equal(live([{ ...failure, taskId: 'old' }], []), undefined)
  assert.equal(projectWork(undefined, 't', [], [], [failure]), undefined)
  assert.deepEqual(live([waiting], []), { focus: { id: 'running', action: 'waiting' } })
  assert.deepEqual(live([], [child]), { focus: { id: 'worker', action: 'review' } })
  assert.equal(live([], [{ ...child, delivery: { status: 'completed' } }]), undefined)
  const reply = { ...child, pending: [{ message: 'private' }] }
  const view = live([waiting, failure], [reply, foreign])
  assert.deepEqual(view, {
    focus: { id: 'worker', action: 'reply' },
    unplanned: { waiting: 1, review: 1, reply: 1 },
  })
  const plan = { taskId: 't', steps: [{ title: 'check', status: 'pending', waitFor: ['bad'] }] }
  assert.deepEqual(live([failure], [reply], plan).focus, { id: 'worker', action: 'reply' })
  assert.deepEqual(live([failure], [], plan).focus, { step: 1, action: 'review' })
  assert.deepEqual(
    live([failure], [], { taskId: 't', steps: [{ title: 'test', status: 'in_progress' }] }),
    { focus: { id: 'bad', action: 'review' } }
  )
  assert.deepEqual(projectWork(undefined, 't', [failure, success], [], [failure, success], ['a']), {
    focus: { id: 'fix', action: 'verify', afterFailure: true },
  })
  assert.equal(
    projectWork(undefined, 't', [failure, success], [], [failure, success], ['a', 'b']),
    undefined
  )
  assert.equal(projectWork(undefined, 't', [success], [], [failure, success], []), undefined)
  assert.deepEqual(
    projectWork(plan, 't', [failure, success], [], [failure, success], ['a']).blocked,
    { 1: ['review:bad'] }
  )
})

test('language negotiation gates raw Python source identically in both transports', () => {
  const record = { kind: 'execute', code: 'print(7)', options: { language: 'python' } }
  for (const mode of ['text', 'native']) {
    assert.throws(() => decode(mode, [record]))
    const enabled = { python: true }
    const { program } = decode(mode, [record], enabled).submission.executions[0]
    assert.equal(program.source, 'print(7)')
    assert.equal(program.language, 'python')
    assert.throws(() => decode(mode, [{ ...record, kind: 'observe' }], enabled))
    assert.throws(() =>
      decode(mode, [{ ...record, options: { language: 'python', modules: { x: 'y' } } }], enabled)
    )
  }
})

for (const mode of ['native', 'text']) {
  test(`${mode}: only finite programs in the same response can bind waitFor ordinals`, () => {
    const batch = (ref, async) => [
      {
        kind: 'execute',
        code: 'console.log(1)',
        options: {
          async,
          plan: [{ title: 'check receipt', status: 'pending', waitFor: [ref] }],
        },
      },
    ]
    assert.deepEqual(decode(mode, batch('@1', true)).submission.plan[0].waitFor, ['@1'])
    for (const ref of ['@0', '@02', '@2', '@-1', '@abc'])
      assert.throws(() => decode(mode, batch(ref, true)))
    for (const value of ['service', 'later']) assert.throws(() => decode(mode, batch('@1', value)))
    assert.throws(() =>
      decode(mode, [
        {
          kind: 'execute',
          options: { async: 'service', control: { kind: 'wait', executionId: 'target' } },
        },
      ])
    )
  })
}

test('work wake uses actual receipts across multiple dependencies and transitive after edges', async () => {
  const { workWake } = await import('../../../dist/act/runtime/utils/work-tree.js')
  const plan = {
    taskId: 'task',
    steps: [
      { title: 'submit', status: 'done', waitFor: ['a', 'b', 'archived'] },
      { title: 'check', status: 'done', after: [1] },
      { title: 'summarize', status: 'pending', after: [2] },
    ],
  }
  const wake = workWake(
    plan,
    ['a', 'b', 'other'],
    [],
    [{ executionId: 'archived', status: 'succeeded', resultRef: 'result' }]
  )
  assert.equal(wake(), false)
  assert.equal(wake('other', 'result-other'), false)
  assert.equal(wake('a', 'result-a'), false)
  assert.equal(wake('b'), false)
  assert.equal(wake('b', 'result-b'), true)
  assert.equal(plan.steps[2].status, 'pending')
  assert.equal(workWake(plan, ['a', 'b'], [], [])(), true, 'invalid dependencies need review')
})

test('one execution negotiates only available languages for every pipe step', () => {
  const config = { python: true, interpreters: ['ruby'] }
  const pipe = [{ language: 'python', code: 'print(input())' }]
  const record = { kind: 'execute', code: 'puts 7', options: { language: 'ruby', pipe } }
  const fields = new NativeTurnDecoder(config).response.tools.find((t) => t.name === 'exec').schema
    .properties.options.properties
  assert.deepEqual(fields.language.enum, ['node', 'python', 'ruby'])
  assert.deepEqual(fields.pipe.items.properties.language.enum, fields.language.enum)
  for (const mode of ['text', 'native']) {
    const { program } = decode(mode, [record], config).submission.executions[0]
    assert.equal(program.language, 'ruby')
    assert.deepEqual(program.pipe, pipe)
    assert.throws(() => decode(mode, [record], { interpreters: ['ruby'] }))
    assert.throws(() => decode(mode, [record], { python: true }))
    for (const options of [
      { pipe: [] },
      { pipe: Array(9).fill(pipe[0]) },
      { pipe: [{ ...pipe[0], args: [] }] },
      { pipe: [{ language: 'node', code: '' }] },
      { language: 'ruby', modules: {} },
      { language: '../ruby' },
    ])
      assert.throws(() => decode(mode, [{ ...record, options }], config))
    assert.throws(() => decode(mode, [{ ...record, kind: 'observe', options: { pipe } }], config))
  }
})
