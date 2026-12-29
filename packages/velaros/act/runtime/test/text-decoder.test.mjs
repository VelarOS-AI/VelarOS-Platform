import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ScriptTurnDecoder as PlatformScriptTurnDecoder } from '../../../dist/act/runtime/impl/ScriptTurnDecoder.js'

function chineseDecoder(...args) {
  const [marker, options, inputs, canFinish, allowPlainReply] = args
  return new PlatformScriptTurnDecoder(marker, options, inputs, canFinish, allowPlainReply, 'zh')
}

const marker = '@@s12345678'
const block = (header, body = '') => `${marker} ${header}\n${body}${body ? '\n' : ''}${marker}\n`
const decode = (text, options = {}, inputs = {}) => {
  const d = chineseDecoder(marker, options, inputs)
  d.push(text)
  return d.finish()
}
const source = "import {output} from 'velaros';output(1);"
test('Shell accepts plain command text and rejects unsupported program payload fields', () => {
  for (const field of [{ input: {} }, { modules: {} }, { blobs: {} }, { sourceRef: 'saved' }])
    assert.throws(
      () => decode(block(`shell(${JSON.stringify(field)})`, field.sourceRef ? '' : 'pwd')),
      /Shell|shell/
    )
  assert.deepEqual(decode(block('execute({sourceRef:"saved"})')).submission.executions[0].program, {
    sourceRef: 'saved',
    retainTurns: 'segment',
  })
})
test('INV-86 stalled protocol-exterior whitespace is bounded across chunks without touching payload', () => {
  const limit = 32
  const program = block('execute', source)
  for (const size of [1, 2, 7, 64]) {
    const decoder = chineseDecoder(marker, { maxIdleWhitespaceChars: limit })
    decoder.push(program)
    const whitespace = ' \t\r\n\u2003'.repeat(8)
    assert.throws(
      () => {
        for (let at = 0; at < whitespace.length; at += size)
          decoder.push(whitespace.slice(at, at + size))
      },
      (error) => error.code === 'PROTOCOL' && error.condition === 'scriptact-idle-whitespace'
    )
    decoder.reset()
    decoder.push(program + ' '.repeat(limit))
    assert.equal(decoder.finish().submission.executions[0].program.source, source)
  }
  const rawWhitespace = ' '.repeat(4097)
  const response = block('blobs("spacing")', rawWhitespace) + block('execute', source)
  const value = decode(response, { maxIdleWhitespaceChars: limit })
  assert.equal(value.submission.executions[0].program.blobs.spacing, rawWhitespace)
  assert.equal(
    decode(`${program + ' '.repeat(limit)}audit text\n${program}`, {
      maxIdleWhitespaceChars: limit,
    }).submission.executions.length,
    2
  )
  assert.equal(
    decode(`${program + ' '.repeat(limit - 1)}\n${marker} done()\nAnswer`, {
      maxIdleWhitespaceChars: limit,
    }).message,
    'Answer'
  )
  const programWithSpacing = `${source}\nconst spacing = "${rawWhitespace}";`
  assert.throws(
    () =>
      decode(`${marker} done()\nAnswer\n${' '.repeat(limit)}`, {
        maxIdleWhitespaceChars: limit,
      }),
    (error) => error.code === 'PROTOCOL' && error.condition === 'scriptact-idle-whitespace'
  )
  assert.equal(
    decode(block('execute', programWithSpacing), {
      maxIdleWhitespaceChars: limit,
    }).submission.executions[0].program.source,
    programWithSpacing
  )
})
const raw = 'const message = `Hello, ${name}`;\n```js\n"quote" \\ backslash\n```\n'
const text = `Before\n\`\`\`js\nexecute()\n\`\`\`\n${block('blobs("payload")', raw)}${block('observe', source)}${block('execute({async:true, input:{x:[1,true,null]}})', source)}After\n${marker} done()\nFinished.`

test('post-program commentary stays in the raw response while progress and explicit final answers remain public', () => {
  for (const tag of ['@@s12345678', '@@s02d79a2765954e4aa16f1931a268b184']) {
    const program = `${tag} execute()\n${source}\n${tag}\n`
    for (const ending of ['', `${tag} done()\nVerified answer.`]) {
      const response = `I will inspect the files.\n${program}Unconfirmed post-program commentary.\n${ending}`
      for (let split = 0; split <= response.length; split++) {
        const decoder = chineseDecoder(tag)
        const events = [
          ...decoder.push(response.slice(0, split)),
          ...decoder.push(response.slice(split)),
        ]
        const result = decoder.finish()
        events.push(...result.events)
        const publicText = `I will inspect the files.\n${ending ? 'Verified answer.' : ''}`
        assert.equal(result.message, publicText, `split ${split}`)
        assert.equal(
          events
            .filter((event) => event.type === 'text')
            .map((event) => event.text)
            .join(''),
          publicText
        )
        assert.equal(result.submission.executions[0].program.source, source)
        assert.equal(result.done, !!ending)
      }
    }
  }
})

test('inter-program commentary never becomes a reply or changes blob and observer payloads', () => {
  const response = `${block('blobs("payload")', raw)}Unconfirmed blob commentary.\n${block('observe', source)}Unconfirmed observer commentary.\n${block('execute', source)}Unconfirmed execution commentary.`
  const decoder = chineseDecoder(marker)
  const events = [...response].flatMap((char) => decoder.push(char))
  const result = decoder.finish()
  events.push(...result.events)
  assert.equal(result.message, '')
  assert.equal(
    events.some((event) => event.type === 'text'),
    false
  )
  assert.equal(result.submission.observe.source, source)
  assert.equal(result.submission.observe.blobs.payload, raw)
  assert.equal(result.submission.executions[0].program.blobs.payload, raw)
})

test('INV-12 every stream split preserves Markdown, opaque payload and program preview exactly', () => {
  const expected = decode(text)
  assert.equal(expected.done, true)
  assert.equal(expected.submission.executions[0].program.blobs.payload, raw)
  assert.equal(expected.submission.executions[0].async, true)
  for (let at = 0; at <= text.length; at++) {
    const d = chineseDecoder(marker)
    const events = [...d.push(text.slice(0, at)), ...d.push(text.slice(at))]
    const result = d.finish()
    events.push(...result.events)
    assert.deepEqual({ ...result, events: [] }, { ...expected, events: [] }, `split ${at}`)
    assert.equal(
      events
        .filter((e) => e.type === 'text')
        .map((e) => e.text)
        .join(''),
      expected.message
    )
    assert.equal(
      events
        .filter((e) => e.type === 'program' && e.index === 0 && e.phase === 'delta')
        .map((e) => e.text)
        .join(''),
      raw
    )
  }
  const d = chineseDecoder(marker)
  for (const char of text) d.push(char)
  assert.equal(d.finish().submission.executions.length, 1)
})

test('CRLF, no final newline, blank payload and marker-like lines are unambiguous', () => {
  const result = decode(
    `${marker} blobs('empty')\r\n${marker}\r\n${marker} execute\r\n${source}\r\n${marker}\r\n${marker} done`
  )
  assert.equal(result.submission.executions[0].program.blobs.empty, '')
  assert.equal(result.submission.executions[0].program.source, source)
  assert.equal(decode('@@s12345678x execute()\ntext').submission, undefined)
  assert.equal(decode(`${block('execute', source)}${marker} done\nmore text`).message, 'more text')
})

test('eight-digit and archived markers preserve exact matching across stream splits', () => {
  for (const tag of [
    '@@s1a2b3c4d',
    '@@s00000000',
    '@@s123456780',
    '@@s3w5e11264sgsf',
    '@@s02d79a2765954e4aa16f1931a268b184',
    '@@scope_1a2b3c4d',
  ]) {
    const options = tag.startsWith('@@scope_') ? { markerPrefix: '@@scope_' } : {}
    const response = `${tag} execute()\n${source}\n${tag}\n${tag} done\nVerified.`
    for (let split = 0; split <= response.length; split++) {
      const decoder = chineseDecoder(tag, options)
      decoder.push(response.slice(0, split))
      decoder.push(response.slice(split))
      const result = decoder.finish()
      assert.equal(result.done, true)
      assert.equal(result.message, 'Verified.')
      assert.equal(result.submission.executions[0].program.source, source)
    }
    const wrong = `${tag.slice(0, -1)}${tag.endsWith('a') ? 'b' : 'a'}`
    const decoder = chineseDecoder(tag, options)
    decoder.push(`${tag} execute()\n${source}\n${wrong}\n`)
    assert.throws(() => decoder.finish(), /控制段缺少闭合标记/u)
  }
})

test('INV-66 closing marker permits trailing spaces across stream splits without trimming payload', () => {
  const payload = `${source}  \n  `
  for (const ending of ['', '\n', '\r\n']) {
    for (const spaces of [' ', '   ']) {
      const response = `${marker} execute()\n${payload}\n${marker}${spaces}${ending}`
      for (let split = 0; split <= response.length; split++) {
        const decoder = chineseDecoder(marker)
        const events = [
          ...decoder.push(response.slice(0, split)),
          ...decoder.push(response.slice(split)),
        ]
        const result = decoder.finish()
        events.push(...result.events)
        assert.equal(result.submission.executions[0].program.source, payload)
        assert.equal(result.message, '')
        assert.equal(
          events.filter((event) => event.type === 'program' && event.phase === 'end').length,
          1
        )
        assert.equal(
          events
            .filter((event) => event.type === 'program' && event.phase === 'delta')
            .map((event) => event.text)
            .join(''),
          payload
        )
      }
    }
  }
  const blob = `${marker} blobs('raw')\n${payload}\n${marker}  \n`
  assert.equal(
    decode(blob + block('execute', source)).submission.executions[0].program.blobs.raw,
    payload
  )
  for (const suffix of [' execute()', ' unexpected', ' \t', ' \u00a0']) {
    assert.throws(() => decode(`${marker} execute()\n${source}\n${marker}${suffix}\n`), {
      code: 'SCRIPT_PROTOCOL',
    })
  }
  assert.throws(() => decode(`${marker}  \n`), { code: 'SCRIPT_PROTOCOL' })
  assert.throws(
    () =>
      decode(`${marker} execute()\n${source}\n${marker}${' '.repeat(64)}\n`, {
        maxHeaderChars: 32,
      }),
    /预算/
  )
})

test('reference edits and immutable host inputs work while the old full bundle is rejected', () => {
  const inputs = { target: { path: 'original' } }
  const d = chineseDecoder(marker, { names: { execute: 'run', done: 'finish' } }, inputs)
  inputs.target.path = 'changed'
  d.push(`${block('run({inputRef:"host:target"})', source)}${marker} finish`)
  assert.equal(d.finish().submission.executions[0].program.input.path, 'original')
  assert.deepEqual(
    decode(block('observe({edits:[{oldText:"a",newText:"b"}]})')).submission.observe.edits,
    [{ oldText: 'a', newText: 'b' }]
  )
  assert.equal(decode(block('observe({clear:true})')).submission.observe, null)
  const program = {
    source,
    modules: { './data.js': 'export const a=1' },
    input: { a: 1 },
    blobs: { inline: 'text' },
  }
  assert.throws(() => decode(block('execute({format:"program"})', JSON.stringify(program))), {
    code: 'SCRIPT_PROTOCOL',
  })
})

test('history headers survive incremental text without creating or replacing a source program', () => {
  const history = {
    kind: 'read',
    snapshotId: 'snapshot',
    pointer: '/result/摘要',
    offset: 2,
    limit: 1024,
  }
  const wire = block(`observe(${JSON.stringify({ history })})`)
  const decoder = chineseDecoder(marker)
  for (const character of wire) decoder.push(character)
  assert.deepEqual(decoder.finish().submission, { observe: { history }, executions: [] })
  const mixed = decode(block('execute', source) + wire).submission
  assert.deepEqual(mixed.observe, { history })
  assert.equal(mixed.executions[0].program.source, source)
})

for (const [name, input] of [
  ['unclosed', `${marker} execute\n${source}`],
  ['nested', `${marker} blobs('x')\n${block('execute', source)}`],
  ['unknown', block('unknown', source)],
  ['expression', block('execute({input: process.exit()})', source)],
  ['spread', block('execute({...x})', source)],
  ['getter', block('execute({get x(){return 1}})', source)],
  ['duplicate argument', block('execute({retain:1,retain:2})', source)],
  ['duplicate blob', block('blobs("x")', '1') + block('blobs("x")', '2')],
  ['done with a non-string argument', `${marker} done(1)`],
  ['done with two arguments', `${marker} done("a", "b")`],
  ['done with a blank reason', `${marker} done("  ")`],
  ['done with an object', `${marker} done({reason:"x"})`],
  ['done twice', `${marker} done\n${marker} done()`],
  ['control after done', `${marker} done\n${block('execute', source)}`],
  ['two observers', block('observe', source) + block('observe', source)],
  ['async observer', block('observe({async:false})', source)],
  ['bad lease', block('execute({retain:0})', source)],
  ['parameter collision', block('execute({input:1,inputRef:"host:p"})', source)],
  ['unexpected field', block('execute({bogus:true})', source)],
  ['clear with content', block('observe({clear:true})', source)],
  ['missing blob name', block('blobs', 'x')],
  ['extra expression', block('execute(); done()', source)],
])
  test(`rejects ${name} before a submission exists`, () =>
    assert.throws(() => decode(input), { code: 'SCRIPT_PROTOCOL' }))

test('done may carry one completion reason for the active goal', () => {
  const result = decode(`答复\n${marker} done("已回答用户的问题")`)
  assert.equal(result.done, true)
  assert.equal(result.completion, '已回答用户的问题')
  assert.equal(result.message, '答复\n')
  assert.equal('completion' in decode(`${marker} done`), false)
  assert.throws(() => decode(`${marker} done("${'x'.repeat(4001)}")`), { code: 'SCRIPT_PROTOCOL' })
})

test('response, header, block budgets and decoder reset are bounded', () => {
  assert.throws(() => decode(text, { maxChars: 5 }), /预算/)
  assert.throws(
    () => decode(block('execute({input:"long"})', source), { maxHeaderChars: 20 }),
    /预算/
  )
  assert.throws(
    () => decode(block('execute', source) + block('execute', source), { maxBlocks: 1 }),
    /数量/
  )
  const d = chineseDecoder(marker)
  d.push(`${marker} execute\n`)
  assert.throws(() => d.finish())
  d.reset()
  d.push(`${marker} done`)
  assert.equal(d.finish().done, true)
})

test('internal delivery requirement is checked at finish and respects configured declaration names', () => {
  let required = false
  const decoder = chineseDecoder(
    marker,
    { names: { execute: 'run', done: 'finish' }, allowed: ['execute', 'done'] },
    {},
    () => required,
    false
  )
  decoder.push('Continue processing.')
  required = true
  assert.throws(
    () => decoder.finish(),
    (error) => {
      assert.equal(error.code, 'SCRIPT_PROTOCOL')
      assert.match(error.message, /run \/ finish/)
      assert.match(error.message, /内部工具须从控制头开始/)
      assert(error.message.includes(`控制头独占一行：\n${marker} run()`))
      assert(error.message.includes(`独立一行写闭合标记：\n${marker}`))
      assert(error.message.includes(`${marker} finish("完成依据")`))
      assert.doesNotMatch(error.message, /observe|execute|done/)
      return true
    }
  )
  const plain = chineseDecoder(marker)
  plain.push('Markdown remains parseable.')
  assert.equal(plain.finish().message, 'Markdown remains parseable.')
})

test('decision repair keeps the control header on its own line after optional progress', () => {
  const decoder = chineseDecoder(marker, {}, {}, () => true)
  assert.throws(
    () => decoder.finish(),
    (error) => {
      assert.match(error.message, /可先写进度.*另起一行写控制头/)
      assert.doesNotMatch(error.message, /第一行直接输出/)
      return true
    }
  )
})

test('decision repair only suggests controls allowed in the current scope', () => {
  const decoder = chineseDecoder(marker, { allowed: ['observe'] }, {}, () => true)
  decoder.push('I will inspect the project.')
  assert.throws(
    () => decoder.finish(),
    (error) => {
      assert(error.message.includes(`${marker} observe()`))
      assert.match(error.message, /只读/)
      assert.doesNotMatch(error.message, /execute|done/)
      return true
    }
  )
})

test('an incorrect closing marker stays rejected and reports the exact current marker', () => {
  for (const header of ['execute()', 'blobs("payload")', 'observe()']) {
    assert.throws(
      () => decode(`${marker} ${header}\n${source}\n${marker.slice(0, -1)}9\n`),
      (error) => {
        assert.equal(error.code, 'SCRIPT_PROTOCOL')
        assert(error.message.includes(`闭合行必须逐字为：\n${marker}\n`))
        assert.match(error.message, /重新输出完整响应/)
        assert.match(error.message, /不能只补闭合行/)
        return true
      }
    )
  }
})

test('INV-63 a new header before closure names the active declaration and exact repair boundary', () => {
  for (const [kind, options] of [
    ['blobs', {}],
    ['execute', {}],
    ['observe', {}],
    ['blobs', { names: { blobs: 'raw', execute: 'run' } }],
  ]) {
    const name = options.names?.[kind] ?? kind
    const next = options.names?.execute ?? 'execute'
    const decoder = chineseDecoder(marker, options)
    const text = `${marker} ${name}(${kind === 'blobs' ? '"payload"' : ''})\nPRIVATE_BLOB_BODY\n${marker} ${next}()\n`
    assert.throws(
      () => {
        for (const character of text) decoder.push(character)
      },
      (error) => {
        assert.equal(error.code, 'SCRIPT_PROTOCOL')
        assert(error.message.includes(`上一 ${name} 控制段`))
        assert(error.message.includes(`闭合行必须逐字为：\n${marker}\n`))
        assert.match(error.message, /重新输出完整响应/)
        assert.match(error.message, /下一控制头不能代替闭合行/)
        assert(!error.message.includes('PRIVATE_BLOB_BODY'))
        return true
      }
    )
  }
  assert.match(chineseDecoder(marker).instructions.split('\n')[0], /允许：blobs,/)
  assert.match(
    chineseDecoder(marker, { names: { blobs: 'raw', execute: 'run' } }).instructions.split('\n')[0],
    /允许：raw,.*run/
  )
  assert.doesNotMatch(
    chineseDecoder(marker, { allowed: ['execute'] }).instructions.split('\n')[0],
    /\bblobs\b/
  )
})

test('normal work instructions begin with an allowed control and honor custom names', () => {
  for (const [allowed, names, expected] of [
    [['execute', 'done'], { execute: 'run', done: 'finish' }, 'run'],
    [['observe'], { observe: 'inspect' }, 'inspect'],
  ]) {
    const decoder = chineseDecoder(marker, { allowed, names })
    assert.equal(decoder.instructions.split(`\n${marker} ${expected}()\n`).length - 1, 1)
    assert.doesNotMatch(decoder.instructions, /output\(1\)/)
    assert.match(decoder.instructions.split('\n')[0], /允许/)
    assert.equal(decoder.instructions.split('\n')[1], `${marker} ${expected}()`)
  }
  assert.doesNotMatch(chineseDecoder(marker, { allowed: ['done'] }).instructions, /继续工作时/)
})

test('host controls retention and model overrides are rejected', () => {
  const program = (header, options) =>
    decode(block(header, source), options).submission.executions[0].program
  assert.equal(program('execute').retainTurns, 'segment')
  assert.throws(() => program('execute({retain:1})'), { code: 'SCRIPT_PROTOCOL' })
  assert.equal(program('execute', { defaultRetain: 4 }).retainTurns, 4)
  assert.throws(() => program('execute({retain:1})', { defaultRetain: 4 }), {
    code: 'SCRIPT_PROTOCOL',
  })
})
