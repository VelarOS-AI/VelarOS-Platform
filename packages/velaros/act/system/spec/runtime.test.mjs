import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createContextInvocationJournal } from '@velaros-ai/context'
import { localContextStorage } from '@velaros-ai/context/node'
import { createOperationRuntime } from '@velaros-ai/kernel'
import {
  codeProgramChecker,
  createKernelScriptSession,
  scriptPackageCompiler,
} from '@velaros-ai/script'

import { ContextMaintenanceState } from '../../../dist/act/system/impl/ContextMaintenanceState.js'
import { AppError } from '@velaros-ai/core/error'
import { ProgramsModuleId, StoreReadModuleId } from '../../../dist/act/system/contract/constants.js'
import { SystemCatalog } from '../../../dist/act/system/impl/SystemCatalog.js'
import { SystemMemoryOperations } from '../../../dist/act/system/impl/SystemMemoryOperations.js'
import { done, turn } from '../../runtime/test/support/model-turn.mjs'
import {
  createTestRuntime as createRuntime,
  seedArchivedNote,
} from '../../runtime/test/support/runtime-fixture.mjs'

const model = (stream) => ({
  id: 'system-test',
  limits: { contextTokens: 100000, inputTokens: 90000, outputTokens: 4096 },
  estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
  stream,
})
async function fixture(t, options = {}) {
  const storage = localContextStorage({ path: ':memory:' })
  const requests = []
  const runtime = await createRuntime({
    storage,
    modules: [],
    model: model(async function* (request) {
      requests.push(request)
      yield* done(request)
    }),
    ...options,
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('s')
  await session.context.append({ kind: 'user', body: 'Maintain progress' })
  return { storage, runtime, session, requests }
}
async function execute(session, source, extra = {}) {
  const result = await session.execute({ source, ...extra })
  assert(result.checked && !result.result.failed, JSON.stringify(result))
  return { receipt: result, value: result.result.value?.default }
}
async function submit(session) {
  const events = []
  for await (const event of session.submit('Continue')) events.push(event)
  assert.equal(events.at(-1).status, 'completed', JSON.stringify(events))
}
const prelude = "import {output} from 'velaros';import * as system from 'velaros:system';"

// 使用真实 Node、Kernel 与 ContextStorage，验证包入口没有另起执行路径。
test('INV-2 系统命名空间和附属模块使用同一归档操作身份', async (t) => {
  const f = await fixture(t)
  const first = await execute(f.session, `${prelude}output('original');`)
  const result = await execute(
    f.session,
    `${prelude}
import * as direct from 'velaros:system-materials';
import {input,blobs} from 'velaros:program';
import {readOriginal} from './original.js';
output({text:await readOriginal(input.ref), blob:blobs.body, same:system.materials===direct, sealed:Object.isSealed(system.materials)});`,
    {
      input: { ref: first.receipt.resultRef },
      blobs: { body: 'literal body' },
      modules: {
        'original.js':
          "import {materials} from 'velaros:system';export async function readOriginal(ref){return (await materials.read({ref})).text;}",
      },
    }
  )
  assert.equal(result.value.same, true)
  assert.equal(result.value.sealed, true)
  assert.equal(result.value.blob, 'literal body')
  assert.match(result.value.text, /original/)
  const journal = await createContextInvocationJournal(f.storage).list('s')
  assert.deepEqual(
    journal.map((item) => [item.prepared.binding.moduleId, item.prepared.operation]),
    [['velaros:system-materials', 'read']]
  )
})

test('INV-3 目录集中展示系统包，成员合同和模板可直接检查执行', async (t) => {
  const f = await fixture(t)
  const listing = await execute(
    f.session,
    `${prelude}output(await system.modules.list({space:'system',limit:1}));`
  )
  assert.equal(listing.value.items.length, 1)
  assert.equal(listing.value.nextOffset, null)
  assert.deepEqual(listing.value.items[0].exports, [
    'modules',
    'environment',
    'programs',
    'executions',
    'goal',
    'materials',
    'store',
  ])
  assert.deepEqual(
    listing.value.items[0].operations
      .filter((operation) => operation.startsWith('executions.'))
      .sort(),
    ['executions.read', 'executions.stop', 'executions.wait']
  )
  assert.equal(listing.value.items[0].binding, undefined)
  const result = await execute(
    f.session,
    `${prelude}output(await system.modules.describe({module:'velaros:system',exports: ['materials'],template:true}));`
  )
  assert.equal(result.value.exports.materials.binding.moduleId, 'velaros:system-materials')
  assert.deepEqual(Object.keys(result.value.exports), ['materials'])
  assert.equal(
    codeProgramChecker.typecheck({
      source: result.value.template,
      granted: [{ namespace: 'velaros:system', declarations: result.value.declarations }],
    }).ok,
    true
  )
  await execute(f.session, result.value.template)
  const root = await execute(
    f.session,
    `${prelude}const description=await system.modules.describe({module:'velaros:system',template:true});if(!description.exports)throw new Error('missing exports');output({template:description.template,modules:description.exports.modules,goal:description.exports.goal,operations:Object.entries(description.exports).flatMap(([member,definition])=>Object.keys(definition.operations).map(name=>member+'.'+name))});`
  )
  assert.deepEqual(listing.value.items[0].operations.toSorted(), root.value.operations.toSorted())
  await execute(f.session, root.value.template)
  assert.equal(result.value.exports.materials.operations.release.allowedModes[0], 'execute')
  assert.equal(root.value.modules.operations.release, undefined)
  assert.deepEqual(Object.keys(root.value.goal.operations), ['get', 'update'])
  assert.equal(root.value.goal.operations.update.allowedModes[0], 'execute')
  const selected = await execute(
    f.session,
    `${prelude}output(await system.modules.describe({module:'velaros:system',exports:['materials.read','store.get']}));`
  )
  assert.deepEqual(Object.keys(selected.value.exports.materials.operations), ['read'])
  assert.deepEqual(Object.keys(selected.value.exports.store.operations), ['get'])
  assert.match(selected.value.declarations, /export function read\(input: MemoryReadInput\)/)
  assert.doesNotMatch(selected.value.declarations, /export function organize\(/)
  assert.equal(selected.value.template, '')
  const exposed = await execute(
    f.session,
    `${prelude}
    import {readFile} from 'node:fs/promises';
    import {join} from 'node:path';
    const {capabilities}=JSON.parse(await readFile(join(process.env.VELAROS_HOST_DIR,'index.json'),'utf8'));
    const privateName=['velaros','executions'].join(':');
    const same=(await import(privateName))===system.executions;
    output({same,raw:capabilities.some(item=>item.module===privateName),public:capabilities.some(item=>item.module==='velaros:system'&&item.member==='executions')});`
  )
  assert.deepEqual(exposed.value, { same: true, raw: false, public: true })
})

test('INV-3 业务模板统一通过 describe 按需读取，查询本身不运行业务操作', async (t) => {
  let reads = 0
  let deny = false
  const template =
    "import {output} from 'velaros';import {read} from 'velaros:example';output(await read());"
  const module = {
    binding: {
      moduleId: 'velaros:example',
      instanceId: 'example',
      generation: 1,
      schemaRevision: '1',
    },
    summary: 'example',
    template,
    operations: {
      read: {
        summary: 'read',
        input: { type: 'null' },
        output: { type: 'string' },
        effects: 'none',
        run: () => {
          reads++
          return 'actual value'
        },
      },
    },
  }
  const f = await fixture(t, {
    modules: [module],
    authorize: async (invocation) => {
      if (deny && invocation.binding.moduleId === 'velaros:modules')
        throw Object.assign(new Error('revoked'), { code: 'HOST_DENIED' })
    },
  })
  const result = await execute(
    f.session,
    `${prelude}import * as program from 'velaros:program';output({description:await system.modules.describe({module:'velaros:example',template:true}),programKeys:Object.keys(program).sort()});`
  )
  assert.equal(result.value.description.template, template)
  assert.deepEqual(result.value.programKeys, ['blobs', 'input'])
  assert.equal(reads, 0)
  assert.equal((await execute(f.session, result.value.description.template)).value, 'actual value')
  assert.equal(reads, 1)
  deny = true
  const denied = await execute(
    f.session,
    `${prelude}try{output(await system.modules.describe({module:'velaros:example'}));}catch(error){output({code:error.code});}`
  )
  assert.deepEqual(denied.value, { code: 'HOST_DENIED' })
  assert.equal(reads, 1)
})

test('INV-4 旧工作笔记可读且模型合同不提供编辑入口', async (t) => {
  const f = await fixture(t)
  const note = await seedArchivedNote(f.session, {
    key: 'progress',
    baseRevision: 0,
    body: 'next inspect state',
  })
  const read = await execute(
    f.session,
    `${prelude}output(await system.materials.read({ref:${JSON.stringify(note.ref)}}));`
  )
  assert.equal(JSON.parse(read.value.text).body, 'next inspect state')
  const listing = await execute(
    f.session,
    `${prelude}output((await system.modules.list({space:'system'})).items[0].operations);`
  )
  assert.deepEqual(listing.value.filter((name) => name.startsWith('materials.')).sort(), [
    'materials.list',
    'materials.read',
    'materials.release',
  ])
})

test('INV-5 系统调用始终经过宿主授权，引用不能跨会话', async (t) => {
  let deny = false
  const f = await fixture(t, {
    authorize: async (invocation) => {
      if (deny && invocation.binding.moduleId === 'velaros:system-materials')
        throw Object.assign(new Error('revoked'), { code: 'HOST_DENIED' })
    },
  })
  const note = await seedArchivedNote(f.session, {
    key: 'private',
    baseRevision: 0,
    body: 'secret',
  })
  deny = true
  const blocked = await execute(
    f.session,
    `${prelude}try{await system.materials.list({kind:'notes'});}catch(error){output(error.code);}`
  )
  assert.equal(blocked.value, 'HOST_DENIED')
  deny = false
  const other = await f.runtime.openSession('other')
  await other.context.append({ kind: 'user', body: 'Other task' })
  const foreign = await execute(
    other,
    `${prelude}try{await system.materials.read({ref:${JSON.stringify(note.ref)}});}catch(error){output(error.code);}`
  )
  assert.equal(foreign.value, 'SCOPE_MISMATCH')
})

test('INV-6 结果租约和历史源码读取使用同一归档，统一读取不重跑历史脚本', async (t) => {
  const f = await fixture(t)
  const first = await execute(f.session, `${prelude}output('once');`)
  const result = await execute(
    f.session,
    `${prelude}const body=await system.materials.read({ref:${JSON.stringify(first.receipt.resultRef)}});const source=await system.materials.read({ref:${JSON.stringify(first.receipt.sourceRef)}});const released=await system.materials.release({ref:${JSON.stringify(first.receipt.resultRef)}});output({released,body,source});`
  )
  assert.equal(result.value.released.executed, false)
  assert.match(result.value.body.text, /once/)
  assert.match(result.value.source.text, /once/)
  const old = await execute(
    f.session,
    `import {output} from 'velaros';import {materials as programs} from 'velaros:system';output(await programs.read({ref:${JSON.stringify(first.receipt.sourceRef)}}));`
  )
  assert.equal(old.value.text, result.value.source.text)
  const log = await createContextInvocationJournal(f.storage).list('s')
  assert.equal(
    log.filter((item) => item.prepared.binding.moduleId === 'velaros:system-materials').length,
    4
  )
})

test('INV-7 精确命中按页分配参数预算，换页不沿用上一页的剩余额度', () => {
  const cards = ['a', 'b', 'c'].map((id) => {
    const moduleId = 'velaros:' + id
    return {
      binding: { moduleId },
      summary: id,
      operations: ['read'],
      description: {
        binding: { moduleId },
        declarations: `declare module '${moduleId}' { /** ${id.repeat(1800)} */ export function read(input: string): void }`,
        operations: { read: { summary: 'read', input: { type: 'string' }, effects: 'none' } },
      },
    }
  })
  const kernel = {
    list: () => ({ items: cards, nextOffset: null }),
    describe: (id) => cards.find((c) => c.binding.moduleId === id).description,
  }
  const catalog = new SystemCatalog({ kernel: () => kernel, allows: () => true })
  const page = catalog.search('s', { query: 'read' })
  assert.deepEqual(
    page.items.map((hit) => !!hit.inputGuide),
    [true, true, false]
  )
  assert.match(
    catalog.search('s', { query: 'read', offset: 2 }).items[0].inputGuide,
    /function read/
  )
})

test('INV-7 自然语言按操作和模块词项检索，精确名称仍优先', () => {
  const cards = [
    [
      'fixture:records',
      '档案归档与版本',
      { restoreEntry: '恢复档案条目', inspect: '查看档案摘要' },
    ],
    ['fixture:dispatch', '配送与确认', { restoreEntry: '恢复暂停的配送批次' }],
    ['fixture:private', '恢复档案条目', { restoreEntry: '历史版本恢复' }],
    [
      'fixture:spectrometry',
      '光谱与观测',
      { alignOffset: '校准波长偏移并记录新的测量结果', observe: '只查看光谱' },
    ],
    [
      'fixture:observatory',
      '波长偏移重新校准、光谱和观测的工作区',
      { display: '显示测量批次', archive: '归档观测的附件', profiles: '枚举档案' },
    ],
    ['fixture:transfer', 'Exchange data between teams', { handoffFile: 'Hand over a document' }],
  ].map(([id, summary, operations]) => ({
    binding: { moduleId: id },
    summary,
    operations: Object.keys(operations),
    description: {
      binding: { moduleId: id },
      declarations: `declare module '${id}' { ${Object.keys(operations)
        .map((name) => `export function ${name}(): void;`)
        .join(' ')} }`,
      operations: Object.fromEntries(
        Object.entries(operations).map(([name, summary]) => [
          name,
          { summary, input: { type: 'null' }, effects: 'none' },
        ])
      ),
    },
  }))
  const catalog = new SystemCatalog({
    kernel: () => ({
      list: () => ({ items: cards, nextOffset: null }),
      describe: (id) => cards.find((card) => card.binding.moduleId === id).description,
    }),
    allows: (_session, id) => id !== 'fixture:private',
  })
  const search = (query, options) => catalog.search('s', { query, ...options })
  assert.deepEqual(
    search('restoreEntry').items.map(({ module, operation, inputGuide }) => [
      module,
      operation,
      !!inputGuide,
    ]),
    [
      ['fixture:dispatch', 'restoreEntry', true],
      ['fixture:records', 'restoreEntry', true],
    ]
  )
  for (const query of ['records restore entry version', '请找回档案条目并核对版本']) {
    const [first] = search(query).items
    assert.equal(first.module, 'fixture:records')
    assert.equal(first.operation, 'restoreEntry')
    assert.equal(first.inputGuide, undefined)
  }
  assert.deepEqual(search('quasar tungsten archive', { module: 'fixture:dispatch' }).items, [])
  assert.deepEqual(search('配送 restore entry', { module: 'fixture:private' }).items, [])
  assert.equal(search('restore entry records', { limit: 1 }).nextOffset, 1)
  assert.equal(search('请重新校准光谱的波长偏移', { limit: 1 }).items[0].operation, 'alignOffset')
  assert.deepEqual(
    search('quartz file handoff').items.map(({ operation }) => operation),
    ['handoffFile']
  )
})

test('INV-7 错误系统包名只引导查询当前授权的公开成员', () => {
  const catalog = new SystemCatalog({
    kernel: () => ({
      list: () => ({
        items: [StoreReadModuleId, ProgramsModuleId].map((moduleId) => ({ binding: { moduleId } })),
        nextOffset: null,
      }),
      describe: () => {
        throw new AppError('NOT_FOUND', '未挂载模块')
      },
    }),
    allows: (_session, id) => id !== ProgramsModuleId,
  })
  const describe = (module) => catalog.describe('s', { module })
  for (const name of ['store', 'velaros:store', StoreReadModuleId])
    assert.throws(() => describe(name), {
      message: /modules\.describe\(\{"module":"velaros:system","exports":\["store"\]\}\)/,
      code: name === StoreReadModuleId ? 'CAPABILITY_DENIED' : 'NOT_FOUND',
    })
  assert.throws(() => describe('programs'), { message: '未挂载模块', code: 'NOT_FOUND' })
  assert.throws(() => describe(ProgramsModuleId), {
    message: '当前会话没有此能力',
    code: 'CAPABILITY_DENIED',
  })
})

test('INV-7 过滤授权后分页，不出现空页跳过可见能力', async () => {
  const definitions = ['a', 'b', 'c', 'd'].map((name) => ({
    binding: { moduleId: `velaros:${name}`, instanceId: name, generation: 1, schemaRevision: '1' },
    summary: name,
    template: `// private template ${name}`,
    operations: {
      read: {
        summary: 'read',
        input: { type: 'null' },
        output: { type: 'null' },
        effects: 'none',
        run: () => null,
      },
    },
  }))
  const kernel = createOperationRuntime({ modules: definitions, journal: {} })
  try {
    let listCalls = 0
    const described = []
    const catalog = new SystemCatalog({
      kernel: () => ({
        list(query) {
          listCalls++
          return kernel.list(query)
        },
        describe(id) {
          described.push(id)
          return kernel.describe(id)
        },
      }),
      allows: (session, id) => session !== 'revoked' && ['velaros:b', 'velaros:d'].includes(id),
    })
    const page = catalog.list('s', { limit: 1, space: 'capability' })
    assert.deepEqual(
      page.items.map((item) => item.specifier),
      ['velaros:b']
    )
    assert.equal(page.nextOffset, 1)
    assert.deepEqual(described, ['velaros:b'])
    const next = catalog.list('s', { limit: 1, offset: page.nextOffset, space: 'capability' })
    assert.deepEqual(
      next.items.map((item) => item.specifier),
      ['velaros:d']
    )
    assert.equal(next.nextOffset, null)
    assert.deepEqual(described, ['velaros:b', 'velaros:d'])
    assert.throws(() => catalog.describe('s', { module: 'velaros:a' }), {
      code: 'CAPABILITY_DENIED',
    })
    const callsBeforeDirectLookup = listCalls
    assert.equal(
      catalog.describe('s', { module: 'velaros:b', template: true }).template,
      kernel.describe('velaros:b').template
    )
    assert.equal(listCalls, callsBeforeDirectLookup)
    described.length = 0
    const found = catalog.search('s', { query: 'READ', limit: 1 })
    assert.deepEqual(
      found.items.map((hit) => hit.module),
      ['velaros:b']
    )
    assert.equal(found.nextOffset, 1)
    assert.deepEqual(described, ['velaros:b', 'velaros:d'])
    const more = catalog.search('s', { query: 'read', offset: found.nextOffset, limit: 1 })
    assert.deepEqual(
      more.items.map((hit) => hit.module),
      ['velaros:d']
    )
    assert.equal(more.nextOffset, null)
    described.length = 0
    const exact = catalog.search('s', { query: 'read', module: 'velaros:d' })
    const { inputGuide } = exact.items[0]
    assert.match(inputGuide, /export function read\(/)
    assert.deepEqual(exact, more)
    assert.deepEqual(catalog.search('revoked', { query: 'read' }).items, [])
    assert.equal(exact.items.length, 1)
    assert.deepEqual(catalog.search('s', { query: 'read', module: 'velaros:a' }).items, [])
    assert.deepEqual(described, ['velaros:d'])
    assert.equal(catalog.search('s', { query: 'rea' }).items[0].inputGuide, undefined)
    assert.deepEqual(catalog.search('s', { query: 'read', space: 'system' }).items, [])
    assert.throws(() => catalog.search('s', { query: '  ' }), { code: 'VALIDATION' })
    const restricted = new SystemCatalog({
      kernel: () => kernel,
      allows: () => true,
      availableExports: () => [],
    })
    assert.deepEqual(restricted.search('s', { query: 'read' }).items, [])
    assert.throws(() => catalog.describe('s', { module: 'velaros:unknown' }), {
      code: 'CAPABILITY_DENIED',
    })
  } finally {
    await kernel.dispose()
  }
})

test('INV-3 业务模块按导出名读合同：只交回它与它用到的类型，没有这个名字时说出它导出了什么', async () => {
  const declarations = [
    "declare module 'velaros:docs' {",
    '  /** 写一份文档。 */',
    '  export function write(input: WriteInput): Promise<Written>',
    '  /** 读一份文档。 */',
    '  export function read(input: { path: string }): Promise<string>',
    '  export interface WriteInput { path: string; blocks: Block[] }',
    "  export type Block = { kind: 'heading' | 'paragraph'; text: string }",
    '  export interface Written { path: string }',
    '}',
  ].join('\n')
  const operation = (summary) => ({
    summary,
    input: { type: 'object' },
    output: { type: 'object' },
    effects: 'none',
    run: () => null,
  })
  const kernel = createOperationRuntime({
    modules: [
      {
        binding: {
          moduleId: 'velaros:docs',
          instanceId: 'docs',
          generation: 1,
          schemaRevision: '1',
        },
        summary: 'docs',
        surface: {
          specifier: 'velaros:docs',
          namespace: 'docs',
          methods: ['write', 'read'],
          declarations,
          template: '// docs',
          revision: '1',
          operations: {
            write: { ...operation('write'), hasInput: true },
            read: { ...operation('read'), hasInput: true },
          },
        },
        operations: { write: operation('write'), read: operation('read') },
      },
    ],
    journal: {},
  })
  try {
    const catalog = new SystemCatalog({ kernel: () => kernel, allows: () => true })
    const write = catalog.describe('s', { module: 'velaros:docs', exports: ['write'] })
    assert.match(write.declarations, /function write/)
    assert.match(write.declarations, /interface WriteInput/)
    assert.match(write.declarations, /type Block/)
    assert.match(write.declarations, /interface Written/)
    assert.doesNotMatch(write.declarations, /function read/)
    assert.deepEqual(Object.keys(write.operations), ['write'])
    assert.equal(write.specifier, 'velaros:docs')
    assert.equal(write.template, '')
    assert.equal(catalog.describe('s', { module: 'velaros:docs' }).template, '')
    assert.deepEqual(
      Object.keys(write.operations.write).filter((k) => write.operations.write[k] !== undefined),
      ['effects']
    )
    assert.equal(
      catalog.describe('s', { module: 'velaros:docs', exports: ['write'], template: true })
        .template,
      '// docs'
    )
    assert.deepEqual(catalog.list('s', {}).items[0].exports, ['write', 'read'])
    assert.equal(catalog.list('s', {}).items[0].contentRevision, write.contentRevision)
    const both = catalog.describe('s', {
      module: 'velaros:docs',
      exports: ['write', 'read', 'write'],
    })
    assert.match(both.declarations, /function write/)
    assert.match(both.declarations, /function read/)
    assert.equal(both.declarations.split('interface WriteInput').length, 2)
    assert.deepEqual(Object.keys(both.operations), ['write', 'read'])
    assert.equal(both.template, '')
    assert.equal(both.contentRevision, write.contentRevision)
    assert.throws(
      () => catalog.describe('s', { module: 'velaros:docs', exports: ['write', 'absent'] }),
      {
        code: 'MODULE_EXPORT',
      }
    )
    assert.throws(() => catalog.describe('s', { module: 'velaros:docs', exports: [] }), {
      code: 'VALIDATION',
    })
    assert.throws(
      () => catalog.describe('s', { module: 'velaros:docs', exports: Array(65).fill('write') }),
      { code: 'VALIDATION' }
    )
    assert.throws(() => catalog.describe('s', { module: 'velaros:docs', exports: ['remove'] }), {
      code: 'MODULE_EXPORT',
      message: /write、read/,
    })
  } finally {
    await kernel.dispose()
  }
})

test('INV-22 真实 Project 合同批量交付减少重复模板与依赖，查询不会运行业务', async (t) => {
  const { VelarProjectModule } = await import('../../../dist/project/contract/surface.js')
  let businessCalls = 0
  const kernel = createOperationRuntime({
    modules: [
      {
        binding: {
          moduleId: VelarProjectModule.specifier,
          instanceId: 'project-contract',
          generation: 1,
          schemaRevision: VelarProjectModule.revision,
        },
        summary: 'project',
        surface: VelarProjectModule,
        operations: Object.fromEntries(
          VelarProjectModule.methods.map((name) => [
            name,
            {
              ...VelarProjectModule.operations[name],
              run: () => {
                businessCalls++
                return null
              },
            },
          ])
        ),
      },
    ],
    journal: {},
  })
  t.after(() => kernel.dispose())
  const catalog = new SystemCatalog({ kernel: () => kernel, allows: () => true })
  const names = ['commit', 'snapshot', 'inspect', 'undo']
  const previousShape = names.map((name) => ({
    declarations: catalog.describe('s', { module: VelarProjectModule.specifier, exports: [name] })
      .declarations,
    template: kernel.describe(VelarProjectModule.specifier).template,
  }))
  const current = catalog.describe('s', { module: VelarProjectModule.specifier, exports: names })
  const previousChars = previousShape.reduce(
    (sum, item) => sum + item.declarations.length + item.template.length,
    0
  )
  assert.ok(
    current.declarations.length < previousChars,
    `${current.declarations.length} < ${previousChars}`
  )
  assert.equal(current.template, '')
  assert.equal(current.declarations.split('路径相对同一个项目根').length, 2)
  for (const name of names)
    assert.match(current.declarations, new RegExp(`export function ${name}\\(`, 'u'))
  assert.equal(current.declarations.split('interface ProjectChangeInput').length, 2)
  assert.equal(businessCalls, 0)
  // 对比的是旧返回形状的确定性材料成本；没有生成模型胜率或时间结论。
  assert.equal(previousShape.length, 4)
  assert.equal(
    codeProgramChecker.typecheck({
      source: "import {commit,snapshot,inspect,undo} from 'velaros:project';",
      granted: [{ namespace: VelarProjectModule.specifier, declarations: current.declarations }],
    }).ok,
    true
  )
})

test('INV-8 任意业务包不能占用系统身份或替换系统入口', async () => {
  for (const id of ['velaros:system', 'velaros:system-memory', 'velaros:program']) {
    const storage = localContextStorage({ path: ':memory:' })
    try {
      await assert.rejects(
        () =>
          createRuntime({
            storage,
            modules: [{ binding: { moduleId: id }, operations: {} }],
          }),
        /系统保留身份/
      )
    } finally {
      await storage.close()
    }
  }
  assert.throws(
    () =>
      scriptPackageCompiler.compile(
        [
          { specifier: 'velaros:system', exports: {} },
          { specifier: 'velaros:system', exports: {} },
        ],
        []
      ),
    /冲突/
  )
  assert.throws(
    () => scriptPackageCompiler.compile([{ specifier: 'velaros:program', exports: {} }], []),
    /冲突/
  )
  assert.throws(
    () =>
      scriptPackageCompiler.compile(
        [{ specifier: 'velaros:system', exports: JSON.parse('{"__proto__":"velaros:x"}') }],
        []
      ),
    /成员无效/
  )
})

test('INV-9 未授予的包成员检查失败且不进入 runner', async () => {
  const definition = {
    binding: {
      moduleId: 'velaros:private',
      instanceId: 'private',
      generation: 1,
      schemaRevision: '1',
    },
    summary: 'private',
    operations: {
      read: {
        summary: 'private',
        input: { type: 'null' },
        output: { type: 'null' },
        effects: 'none',
        run: () => null,
      },
    },
  }
  const kernel = createOperationRuntime({ modules: [definition], journal: {} })
  let ran = false
  try {
    const script = createKernelScriptSession({
      runtime: kernel,
      runner: {
        run: () => {
          ran = true
          throw new Error('must not run')
        },
      },
      sessionId: 's',
      executionId: 'test',
      allowedModules: [],
      packages: [{ specifier: 'velaros:system', exports: { private: 'velaros:private' } }],
    })
    const program = {
      source: "import {private as secret} from 'velaros:system';await secret.read();",
    }
    assert.equal(script.check(program).ok, false)
    const outcome = await script.run(program)
    assert.equal(outcome.checked, false)
    assert.equal(ran, false)
  } finally {
    await kernel.dispose()
  }
})

test('INV-10 无业务能力的子任务具有自己的系统包，不继承父会话笔记', async (t) => {
  let childCalls = 0
  const child = model(async function* (request) {
    if (++childCalls === 1) {
      yield turn(request, {
        execute: {
          source: `${prelude}const before=await system.materials.list({kind:'notes'});if(before.items.length)throw new Error('parent leaked');output('own progress');output(await system.modules.list({space:'capability'}));`,
        },
      })
      yield { type: 'finish', reason: 'stop' }
    } else {
      assert.match(JSON.stringify(request.materials), /own progress/)
      yield* done(request)
    }
  })
  let parentCalls = 0
  const parentModel = model(async function* (request) {
    if (++parentCalls === 1) {
      yield turn(request, {
        execute: {
          source:
            "import {start,wait} from 'velaros:agents';import {output} from 'velaros';const job=await start({task:'work',profile:'worker'});output(await wait({id:job.id}));",
        },
      })
      yield { type: 'finish', reason: 'stop' }
    } else {
      assert.match(JSON.stringify(request.materials), /completed/)
      yield* done(request)
    }
  })
  const f = await fixture(t, {
    model: parentModel,
    agents: { profiles: { worker: { model: child, modules: [] } }, concurrency: 1, maxChildren: 1 },
  })
  await seedArchivedNote(f.session, { key: 'parent', baseRevision: 0, body: 'private parent' })
  await submit(f.session)
  assert.equal(childCalls, 2)
  const parent = await execute(
    f.session,
    `${prelude}output(await system.materials.list({kind:'notes'}));`
  )
  assert.deepEqual(
    parent.value.items.map((item) => item.key),
    ['parent']
  )
})

test('INV-11 执行源码与工作笔记可以跨 Runtime 重启恢复', async () => {
  const root = await mkdtemp(join(tmpdir(), 'system-resume-'))
  const path = join(root, 'state.sqlite')
  const open = async () =>
    createRuntime({
      storage: localContextStorage({ path }),
      modules: [],
    })
  let runtime = await open()
  try {
    const session = await runtime.openSession('persist')
    await session.context.append({ kind: 'user', body: 'Persistent task' })
    await seedArchivedNote(session, { key: 'progress', baseRevision: 0, body: 'resume me' })
    const saved = await session.execute({
      source: `${prelude}output(await system.materials.list({kind:'notes'}));`,
    })
    await runtime.close()
    runtime = await open()
    const resumed = await runtime.openSession('persist')
    const result = await execute(
      resumed,
      `${prelude}output({notes:await system.materials.list({kind:'notes'}),source:await system.materials.read({ref:${JSON.stringify(saved.sourceRef)}})});`
    )
    assert.equal(result.value.notes.items[0].revision, 1)
    assert.match(result.value.source.text, /velaros:system/)
  } finally {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('memory unifies input, saved source, note and result discovery with paged reads', async (t) => {
  const f = await fixture(t)
  await seedArchivedNote(f.session, {
    key: 'indexed',
    baseRevision: 0,
    title: 'Human title',
    body: 'primary text',
  })
  const saved = await execute(f.session, `${prelude}output('non-empty script body');`)
  const listing = await execute(
    f.session,
    `${prelude}output({inputs:await system.materials.list({kind:'inputs'}),programs:await system.materials.list({kind:'programs'}),results:await system.materials.list({kind:'results'}),notes:await system.materials.list({kind:'notes',query:'Human title'})});`
  )
  assert(listing.value.inputs.items.some((item) => item.kind === 'user'))
  assert(listing.value.programs.items.some((item) => item.ref.id === saved.receipt.sourceRef))
  assert(listing.value.results.items.some((item) => item.ref.id === saved.receipt.resultRef))
  assert.equal(listing.value.notes.items[0].key, 'indexed')
  const read = await execute(
    f.session,
    `${prelude}output(await system.materials.read({ref:${JSON.stringify(saved.receipt.sourceRef)},offset:0,limit:20}));`
  )
  assert.equal(read.value.text.length, 20)
  assert(read.value.totalChars > 20)
})

test('a file explicitly attached to a new task is readable while unrelated previous-task notes stay outside scope', async (t) => {
  let phase = 'initial'
  let checked = false
  const f = await fixture(t, {
    model: model(async function* (request) {
      if (phase === 'initial' || checked) {
        yield* done(request)
        return
      }
      const goal = JSON.parse(request.materials[0].text).partitions.task.goals[0]
      assert.deepEqual(JSON.parse(goal.text).read, {
        module: 'velaros:system',
        export: 'materials',
        operation: 'read',
        input: { ref: goal.record.ref },
      })
      checked = true
      yield turn(request, {
        execute: {
          source: `${prelude}const file=await system.materials.read({ref:${JSON.stringify(file.ref)}});if(file.text!=='Reattached contents')throw Error('file missing');try{await system.materials.read({ref:${JSON.stringify(oldNote)}});throw Error('old note leaked')}catch(error){if(error.code!=='SCOPE_MISMATCH')throw error}output(file.text);`,
        },
      })
      yield { type: 'finish', reason: 'stop' }
    }),
  })
  const file = await f.session.context.append({
    kind: 'audit',
    title: 'upload',
    body: 'Reattached contents',
  })
  const oldNote = (
    await seedArchivedNote(f.session, { key: 'old', baseRevision: 0, body: 'Previous task secret' })
  ).ref
  await submit(f.session)
  phase = 'new'
  const events = []
  for await (const event of f.session.submit({
    text: 'Read the attached file',
    task: 'new',
    files: [{ ref: file.ref, name: 'again.txt', mediaType: 'text/plain' }],
  }))
    events.push(event)
  assert.equal(events.at(-1).status, 'completed', JSON.stringify(events))
  assert(checked)
  const state = new ContextMaintenanceState('s', f.storage)
  const snapshot = await state.snapshot(8000, new AbortController().signal)
  assert.equal(
    (await state.read(snapshot, file.ref, 0, 100, new AbortController().signal)).text,
    'Reattached contents'
  )
})

test('INV-3 模型可无参数发现并直接读取有类型的模板与声明', async (t) => {
  const f = await fixture(t)
  const result = await execute(
    f.session,
    `${prelude}const page=await system.modules.list();const api=await system.modules.describe({module:'velaros:system',exports: ['materials'],template:true});output({count:page.items.length,template:api.template.slice(0,200),declarations:api.declarations});`
  )
  assert(result.value.count > 0)
  assert.match(result.value.template, /materials/)
  assert.match(result.value.declarations, /declare module/)
})

test('field recall verifies the host selector receipt and whole archive reads use the same port', async () => {
  const page = { text: 'original archive', offset: 0, totalChars: 16 }
  const ctx = {
    abortSignal: new AbortController().signal,
    memory: { readMaterial: async () => page },
  }
  const operations = new SystemMemoryOperations()
  assert.equal(await operations.read({ ref: 'result' }, ctx), page)
  await assert.rejects(operations.read({ ref: 'result', pointer: '/output/blocks/0/value' }, ctx), {
    code: 'UNAVAILABLE',
  })
  await assert.rejects(operations.read({ ref: 'result', invocation: 'call-id' }, ctx), {
    code: 'UNAVAILABLE',
  })
})

for (const inputText of ['preserve '.repeat(160), '中文 "quoted" \\ path\n'.repeat(70)])
  test('maintenance preserves whole fitting inputs before paging recent evidence', async (t) => {
    const f = await fixture(t)
    const input = await f.session.context.append({ kind: 'user', body: inputText })
    await f.session.view.begin(input.ref)
    await f.session.context.append({ kind: 'assistant', body: 'Earlier evidence. '.repeat(3000) })
    const state = new ContextMaintenanceState('s', f.storage)
    const snapshot = await state.snapshot(20000, new AbortController().signal)
    const whole = state.material(snapshot, 30000)
    const completeInputSize = JSON.stringify({ ...whole, recent: [] }).length
    const budget = completeInputSize + 300
    const material = state.material(snapshot, budget)
    assert.equal(material.inputs.find((item) => item.ref.id === input.ref.id).text, inputText)
    assert(JSON.stringify(material).length <= budget)
    const paged = state.material(snapshot, Math.floor(completeInputSize / 2))
    assert(paged.inputs.some((item) => item.nextOffset !== null))
    assert(paged.recent.some((item) => item.text.length > 0))
    assert(JSON.stringify(paged).length <= Math.floor(completeInputSize / 2))
  })
