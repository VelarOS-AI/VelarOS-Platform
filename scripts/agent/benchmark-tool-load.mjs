import { createCapabilityModule } from '../../packages/velaros/dist/act/runtime/index.js'
import {
  VelarBrowserModule,
  VelarDevtoolsModule,
  VelarCdpModule,
} from '../../packages/velaros/dist/browser/contract/surface.js'
import { VelarComputerModule } from '../../packages/velaros/dist/computer/contract/surface.js'
import { VelarOfficeModule } from '../../packages/velaros/dist/office/contract/surface.js'

import { modelRequestEncoder } from '../../packages/kernel/dist/index.js'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  createTestRuntime,
  createTestStorage,
} from '../../packages/velaros/act/runtime/test/support/runtime-fixture.mjs'

// 固定回答，真实组帧、发现、文件读写和归档。展示 UTF-16 字符数，不估算供应商用量。
const calculate = `import {readFile,writeFile} from 'node:fs/promises'
const records = JSON.parse(await readFile('orders.json','utf8'))
const paid = records.filter(item => item.paid)
const cents = paid.reduce((sum,item) => sum + item.cents, 0)
await writeFile('total.json',JSON.stringify({count:paid.length,cents}))
console.log(cents)`
const lookup = `import {modules} from 'velaros:system'
const {items} = await modules.search({module:'velaros:browser',query:'open',limit:1})
console.log(items[0].module,items[0].operation,items[0].summary)`

async function measure(language, rich) {
  const modules = !rich
    ? []
    : [
        VelarOfficeModule,
        VelarComputerModule,
        VelarBrowserModule,
        VelarDevtoolsModule,
        VelarCdpModule,
      ].map((surface) =>
        createCapabilityModule({
          surface,
          instanceId: surface.specifier,
          implementation: Object.fromEntries(
            surface.methods.map((name) => [
              name,
              () => assert.fail('discovery executed an operation'),
            ])
          ),
          context: () => assert.fail('discovery constructed an operation context'),
        })
      )
  const root = await mkdtemp(join(tmpdir(), 'velar-tool-load-'))
  const frames = []
  const model = {
    id: 'offline',
    nativeTools: true,
    limits: { contextTokens: 200000, inputTokens: 180000, outputTokens: 4096 },
    estimate: async () => ({ tokens: 12000, precision: 'exact', basis: 'fixture' }),
    async *stream(request) {
      const runtime = JSON.parse(
        request.materials.findLast((m) => m.origin === 'runtime-view').text
      ).partitions.runtime
      const messages = modelRequestEncoder.messages(request)
      const tools = JSON.stringify(request.response.tools)
      frames.push({
        instructions: request.instructions,
        tools,
        cacheKey: request.cacheKey,
        inventory: JSON.stringify(runtime.inventory).length,
        messages: JSON.stringify(messages).length,
      })
      if (frames.length === 1) {
        if (rich)
          yield { type: 'tool-call', value: { id: 'find', name: 'exec', input: { code: lookup } } }
        yield { type: 'tool-call', value: { id: 'sum', name: 'exec', input: { code: calculate } } }
      } else {
        assert.ok(runtime.jobs.every((job) => job.status === 'succeeded' && job.resultRef))
        assert.equal(runtime.jobs.length, rich ? 2 : 1)
        if (rich) assert.match(JSON.stringify(messages), /velaros:browser open /)
        yield { type: 'tool-call', value: { id: 'done', name: 'done', input: { message: '1280' } } }
      }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  let rt
  try {
    await writeFile(
      join(root, 'orders.json'),
      JSON.stringify([
        { paid: true, cents: 1000 },
        { paid: false, cents: 90 },
        { paid: true, cents: 280 },
      ])
    )
    rt = await createTestRuntime(
      {
        promptLanguage: language,
        storage: await createTestStorage(root),
        model,
        protocol: { transport: 'tools' },
        modules,
        context: { sources: [] },
        limits: { turns: 6 },
      },
      { cwd: root }
    )
    const session = await rt.openSession('test')
    let last
    const task = rich ? 'Find the browser open operation. ' : ''
    for await (const e of session.submit(
      task + 'Sum paid orders from orders.json into total.json and report cents.'
    )) {
      assert.notEqual(e.type, 'error', JSON.stringify(e))
      last = e
    }
    assert.equal(last.status, 'completed')
    assert.deepEqual(JSON.parse(await readFile(join(root, 'total.json'), 'utf8')), {
      count: 2,
      cents: 1280,
    })
    assert.equal(frames.length, 2)
    const [first, second] = frames
    assert.ok(first.cacheKey)
    assert.equal(first.cacheKey, second.cacheKey)
    assert.equal(first.instructions, second.instructions)
    assert.equal(first.tools, second.tools)
    const { inventory, tools, instructions, messages } = first
    console.log(
      JSON.stringify({
        language,
        rich,
        inventory,
        tools: tools.length,
        instructions: instructions.length,
        messages,
        total: tools.length + instructions.length + messages,
        turns: frames.length,
      })
    )
  } finally {
    await rt?.close()
    await rm(root, { recursive: true, force: true })
  }
}
for (const language of ['zh', 'en']) for (const rich of [false, true]) await measure(language, rich)
