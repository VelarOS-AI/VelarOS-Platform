import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { modelRequestEncoder } from '@velaros-ai/kernel'
import { nodeRuntimePackages } from '@velaros-ai/script'

import { createCapabilityModule } from '../../../dist/act/runtime/index.js'
import { frameEnvironment } from '../../../dist/act/runtime/utils/environment.js'
import {
  boundedInventory,
  inventoryForFrame,
  presentInventory,
} from '../../../dist/act/runtime/utils/inventory.js'
import { capabilityHints, platformWorkflow } from '../../../dist/act/runtime/utils/inventory.js'
import { nodeRuntimeInstructions } from '../../../dist/act/runtime/utils/node-instructions.js'
import {
  VelarBrowserModule,
  VelarDevtoolsModule,
  VelarCdpModule,
} from '../../../dist/browser/contract/surface.js'
import { VelarComputerModule } from '../../../dist/computer/contract/surface.js'
import { VelarFeaturesModule } from '../../../dist/features/contract/surface.js'
import { VelarOfficeModule } from '../../../dist/office/contract/surface.js'

import { done, marker, modelText, turn } from './support/model-turn.mjs'
import { unavailableCodeIndex, withProjectFixture } from './support/project-fixture.mjs'
import {
  createTestRuntime as createRuntime,
  createTestStorage,
} from './support/runtime-fixture.mjs'

test('work tree carries one import line per entry so the model never guesses a specifier', () => {
  const capability = (moduleId, operations) => ({
    binding: { moduleId, instanceId: 'i', generation: 1, schemaRevision: '1' },
    summary: 'fixture',
    operations,
    declarations: '',
  })
  const operation = {
    summary: 'op',
    input: { type: 'null' },
    output: { type: 'null' },
    effects: 'none',
  }
  const hints = capabilityHints(
    [
      capability('velaros:sessions', { ask: operation }),
      capability('velaros:system-memory', { recall: operation }),
    ],
    [{ specifier: 'velaros:system', exports: { memory: 'velaros:system-memory' } }],
    ['execute']
  )
  assert.equal(
    hints.find((hint) => hint.module === 'velaros:sessions').import,
    "import * as sessions from 'velaros:sessions'"
  )
  assert.equal(
    hints.find((hint) => hint.member === 'memory').import,
    "import {memory} from 'velaros:system'"
  )
  // 每个入口的指引末尾都带这次真正要写的那行导入。
  const workflow = platformWorkflow('en', [], { node: true, execute: true, observe: false })
  assert.match(
    workflow.find(({ id }) => id === 'platform/sessions').guidance,
    /import \{ask\} from 'velaros:sessions'$/
  )
  assert.match(
    workflow.find(({ id }) => id === 'platform/store').guidance,
    /import \{store\} from 'velaros:system'$/
  )
})

const driver = (stream) => ({
  id: 'instructions-test',
  limits: { contextTokens: 100000, inputTokens: 90000, outputTokens: 4096 },
  estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'test' }),
  stream,
})

// 仅作提示词评审预算，不截断实际请求；必要说明增长时连同字段理由调整。
const InstructionReviewBudgets = {
  // Node、预装库、协作发现和项目原文保护示例；不为省字删除合同。
  prefixChars: 2200,
  // 在前缀之上保留完整执行协议、控制语义与错误恢复说明。
  // 为多语言原文、换行和草稿修复流程保留独立空间。
  fullChars: 5000,
  // 工作树从目标到完成的选路说明。
  workflowChars: 2000,
  // 项目空间常驻可直接调用的事务合同，用于省掉查目录与声明的模型往返。
  projectChars: 1350,
}

/** project-tools.js 的源码按设计整份放进说明（模型可读可改），单独计量，不占其余预算。 */
function withoutProjectTools(text) {
  return text
}
test('基础 Node 提示不因挂载领域模块而自动注入工作区任务规则', () => {
  const full = nodeRuntimeInstructions('zh')
  assert.match(full, /runtime\.inventory\.packages/)
  assert.match(full, /index\.json 的 standard/)
  assert.match(full, /scriptWorkspace\/scripts/)
  const ordinary = withoutProjectTools(full)
  assert.match(ordinary, /Node.js ESM/)
  assert.doesNotMatch(ordinary, /fs-extra|lodash-es|date-fns|csv-parse|cheerio/)
  assert.match(ordinary, /operationPaths\[操作名\]/)
  assert.doesNotMatch(ordinary, /commit\(|rgPath|velaros:code.query|新增测试|打包入口|inspect\(\{/)
})

test('Bash preference follows the available interpreters independently of Python', () => {
  for (const language of ['zh', 'en']) {
    for (const python of [true, false]) {
      const enabled = nodeRuntimeInstructions(language, python, ['bash', 'sh'])
      assert.match(
        enabled,
        language === 'zh'
          ? /简单命令通常.*language="bash"/
          : /simple commands.*language="bash".*usually/
      )
      assert.ok(enabled.indexOf('language="bash"') < enabled.indexOf('Node.js ESM'))
      assert.equal(enabled.includes('language="python"'), python)
      assert.match(enabled, /Git/)
      assert.doesNotMatch(enabled, /不用其他语言包装|without a wrapper|Promise\.all/)
      for (const interpreters of [undefined, [], ['sh']]) {
        assert.doesNotMatch(nodeRuntimeInstructions(language, python, interpreters), /bash/i)
      }
    }
  }
})

async function fixture(t, options, execution = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'runtime-instructions-'))
  const runtime = await createRuntime(
    {
      storage: await createTestStorage(dataDir),

      ...options,
      context: { maintenance: false, ...options?.context },
    },
    execution
  )
  t.after(async () => {
    await runtime.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  return { runtime, dataDir, session: await runtime.openSession('main') }
}

function inventory(request) {
  const { inventory } = JSON.parse(
    request.materials.find((item) => item.origin === 'runtime-view').text
  ).partitions.runtime
  const capabilities = Object.values(inventory.workflow).flatMap((stage) => stage.capabilities)
  return { ...inventory, capabilities }
}

function routes(stage, module, operation, member) {
  return (
    stage.capabilities.find(
      (capability) => capability.module === module && capability.member === member
    )?.operations[operation]?.routes ?? []
  )
}

test('宿主能力目录保留单行、多行与 CRLF 模块说明，缺失说明仍回退模块名', () => {
  const description = '持久命令台：开发服务器在任务结束后继续运行。'
  for (const [declarations, expected] of [
    [`/** ${description} 后续细节。 */\ndeclare module 'fixture:console' {}`, description],
    [
      `/**\r\n * ${description}\r\n * 后续细节。\r\n */\r\ndeclare module "fixture:console" {}`,
      description,
    ],
    [
      `/**\n * 持久命令台：开发服务器\n * 在任务结束后继续运行。\n */\ndeclare module 'fixture:console' {}`,
      description,
    ],
    ["/**\n * 无句号的简介\n * 后续说明\n */\ndeclare module 'fixture:console' {}", '无句号的简介'],
    ["declare module 'fixture:console' {}", 'fixture:console'],
    ["/** */\ndeclare module 'fixture:console' {}", 'fixture:console'],
    [
      "/** 其他类型说明 */\ninterface Other {}\n/** 模块说明 */\ndeclare module 'fixture:console' {}",
      'fixture:console',
    ],
  ]) {
    const module = createCapabilityModule({
      surface: {
        specifier: 'fixture:console',
        namespace: 'console',
        revision: '1',
        methods: [],
        operations: {},
        declarations,
        template: '',
      },
      instanceId: 'summary-regression',
      implementation: {},
      context: () => assert.fail('discovery must not invoke capabilities'),
    })
    assert.equal(module.summary, expected)
  }
})

test('INV-57 子任务首帧按自己的授权展示能力，不继承父任务专属入口', async (t) => {
  const parentFrames = []
  const childFrames = []
  const surface = VelarOfficeModule
  const office = createCapabilityModule({
    surface,
    instanceId: surface.specifier,
    implementation: Object.fromEntries(
      surface.methods.map((name) => [name, () => assert.fail('discovery ran office')])
    ),
    context: () => assert.fail('discovery constructed office context'),
  })
  const f = await fixture(t, {
    modules: [office],
    executionDepth: 'max',
    workflow: ({ kind, depth }) => {
      if (kind === 'worker') {
        assert.equal(depth, 'max')
        return { stages: { verify: 'Check the assigned evidence.' } }
      }
    },
    agents: {
      concurrency: 1,
      maxChildren: 1,
      profiles: {
        worker: {
          modules: [],
          node: true,
          model: driver(async function* (request) {
            childFrames.push(request)
            yield* done(request)
          }),
        },
      },
    },
    model: driver(async function* (request) {
      parentFrames.push(request)
      if (parentFrames.length === 1) {
        yield turn(request, {
          execute: {
            source:
              "import {start,wait} from 'velaros:agents';const job=await start({task:'Describe this environment',profile:'worker'});console.log(await wait({id:job.id}));",
          },
        })
        yield { type: 'finish', reason: 'stop' }
      } else yield* done(request)
    }),
  })
  for await (const event of f.session.submit('Delegate a small inspection'))
    assert.notEqual(event.type, 'error', JSON.stringify(event))
  assert.ok(
    inventory(parentFrames[0]).capabilities.some((item) => item.module === 'velaros:office')
  )
  assert.ok(childFrames.length > 0)
  assert.match(parentFrames[0].instructions, /与用户协作：/)
  assert.doesNotMatch(childFrames[0].instructions, /与用户协作：/)
  assert.match(childFrames[0].instructions, /Check the assigned evidence/)
  assert.doesNotMatch(parentFrames[0].instructions, /Check the assigned evidence/)
  for (const frame of [parentFrames[0], childFrames[0]]) {
    assert.match(frame.instructions, /investigate：[^\n]+\n改动前先盘查现状/)
  }
  const delegation = routes(
    inventory(parentFrames[0]).workflow.execute,
    'velaros:agents',
    'start'
  ).find(({ id }) => id === 'platform/delegate-subtask')
  assert.equal(delegation.use, undefined)
  assert.match(parentFrames[0].compiledPrompt, /platform\/delegate-subtask/)
  assert.match(delegation.guidance, /start\(\{title,task\}\).*waitAny\(\{ids\}\)/)
  assert.match(parentFrames[0].instructions, /runtime\.assignment/)
  assert.doesNotMatch(childFrames[0].instructions, /runtime\.assignment/)
  assert.ok(
    !routes(inventory(childFrames[0]).workflow.execute, 'velaros:agents', 'start').some(
      ({ id }) => id === 'platform/delegate-subtask'
    )
  )
  assert.match(childFrames[0].instructions, /只做分配的工作.*证据.*velaros:interaction.ask/)
  assert.ok(
    !inventory(childFrames[0]).capabilities.some((item) =>
      ['velaros:office', 'velaros:agents'].includes(item.module)
    )
  )
  assert.ok(inventory(childFrames[0]).packages.length > 0)
})

test('Node guidance follows individual imports, command permissions and project binding', () => {
  const commands = { name: 'execa', runtimeImport: 'velaros:npm/execa' }
  const files = { name: 'globby' }
  const compare = { name: 'diff' }
  const all = [commands, files, compare]
  for (const language of ['zh', 'en']) {
    for (const projectsBound of [true, false]) {
      const guidance = (packages, overrides = {}) =>
        platformWorkflow(language, packages, {
          projectsBound,
          node: true,
          execute: true,
          observe: true,
          ...overrides,
        })
          .filter(({ id }) => ['platform/dev', 'platform/dev-run', 'platform/execa'].includes(id))
          .map(({ guidance }) => guidance)
          .join(' ')
      const full = guidance(all)
      assert.doesNotMatch(guidance(all, { bash: true }), /execa|reject:false|stdin:/)
      assert.doesNotMatch(full, /reject:false|stdin:/)
      assert.match(full, /import \{execa\} from "velaros:npm\/execa"/)
      assert.match(
        full,
        language === 'zh' ? /按模式查找文件可用 globby/ : /globby to find files by pattern/
      )
      assert.match(full, language === 'zh' ? /比较文本差异可用 diff/ : /diff to compare text/)
      assert.doesNotMatch(full, /简单操作直接用 Node|native Node APIs for simple/)
      assert.doesNotMatch(full, /undefined|\{0\}/)
      assert.doesNotMatch(guidance([]), /globby|execa|\bdiff\b/)
      for (const pkg of all) {
        const broken = all.map((item) => (item === pkg ? { ...item, error: 'unavailable' } : item))
        const partial = guidance(all.filter((item) => item !== pkg))
        assert.equal(guidance(broken), partial)
        for (const item of all) assert.equal(partial.includes(item.name), item !== pkg)
      }
      const readOnly = guidance(all, { execute: false })
      assert.doesNotMatch(readOnly, /execa/)
      assert.match(readOnly, /globby.*diff/)
      assert.equal(guidance(all, { execute: false, observe: false }), '')
      assert.equal(guidance(all, { node: false }), '')
    }
  }
})

test('INV-57 首帧直接交付真实领域能力用途和已安装 npm，详细合同按需查询', async (t) => {
  const frames = []
  const modules = [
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
        surface.methods.map((name) => [name, () => assert.fail('discovery executed an operation')])
      ),
      context: () => assert.fail('discovery constructed an operation context'),
    })
  )
  const workspace = await mkdtemp(join(tmpdir(), 'runtime-primer-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const f = await fixture(
    t,
    await withProjectFixture(
      {
        modules,
        model: driver(async function* (request) {
          frames.push(request)
          yield* done(request)
        }),
      },
      { root: workspace }
    ),
    { cwd: workspace }
  )
  for await (const event of f.session.submit('What can this environment do?'))
    assert.notEqual(event.type, 'error', JSON.stringify(event))
  const first = inventory(frames[0])
  assert.deepEqual(Object.keys(first.workflow), [
    'orient',
    'investigate',
    'execute',
    'verify',
    'finish',
  ])
  assert.ok(!first.workflow.orient.capabilities.some(({ member }) => member === 'goal'))
  assert.ok(first.workflow.investigate.capabilities.some(({ member }) => member === 'modules'))
  assert.ok(first.workflow.execute.capabilities.some(({ module }) => module === 'velaros:project'))
  assert.ok(!first.workflow.verify.capabilities.some(({ member }) => member === 'executions'))
  assert.ok(first.workflow.finish.branches.every(({ id }) => id !== 'platform/remember'))
  for (const module of [
    'velaros:office',
    'velaros:computer',
    'velaros:browser',
    'velaros:project',
  ]) {
    const card = first.capabilities.find((item) => item.module === module)
    const description = f.runtime.describe(module)
    assert.ok(card.summary && description.summary.startsWith(card.summary))
    if (Object.keys(description.operations).length > 5) {
      assert.equal(card.operationCount, Object.keys(description.operations).length)
      assert.ok(Object.values(card.operations).every((node) => node.routes?.length))
    } else assert.deepEqual(Object.keys(card.operations), Object.keys(description.operations))
    for (const [name, { summary, routes }] of Object.entries(card.operations)) {
      if (['velaros:browser', 'velaros:computer'].includes(module) && !routes?.length)
        assert.equal(summary, undefined)
      else assert.ok(summary && description.operations[name].summary.startsWith(summary))
    }
    assert.ok(frames[0].compiledPrompt.includes(module))
    assert.ok(frames[0].compiledPrompt.includes(card.summary))
    assert.ok(!frames[0].instructions.includes(f.runtime.describe(module).declarations))
  }
  assert.deepEqual(first.onDemand.toSorted(), [
    'environment',
    'executions',
    'goal',
    'programs',
    'store',
    'velaros:cdp',
    'velaros:devtools',
  ])
  assert.ok(first.capabilities.every((item) => !item.module.startsWith('velaros:system-')))
  assert.ok(first.capabilities.some((item) => item.module === 'velaros:search'))
  assert.ok(first.capabilities.every((item) => !first.onDemand.includes(item.member)))
  assert.doesNotMatch(JSON.stringify(first.workflow), /platform\/(store|package-environment)/)
  for (const pkg of nodeRuntimePackages.defaults())
    assert.deepEqual(
      first.packages.find((item) => item.name === pkg.name),
      { name: pkg.name, runtimeImport: `velaros:npm/${pkg.name}`, fallbackVersion: pkg.version }
    )
  assert.equal(first.totals.capabilities, first.capabilities.length + first.onDemand.length)
  assert.match(frames[0].instructions, /runtime.inventory/)
  const catalog = await f.session.execute({
    source:
      "import {modules} from 'velaros:system'; export default await modules.list({limit:64});",
  })
  assert.equal(catalog.result.value.nextOffset, null)
  const listed = catalog.result.value.items.flatMap(({ specifier, operations }) =>
    operations.map((operation) => `${specifier}/${operation}`)
  )
  const frameOperations = first.capabilities.flatMap(({ module, member, operations }) =>
    Object.keys(operations).map(
      (operation) => `${module}/${member ? `${member}.` : ''}${operation}`
    )
  )
  const deferred = listed.filter(
    (name) =>
      (first.capabilities.some(
        (card) => card.operationCount && name.startsWith(card.module + '/')
      ) &&
        !frameOperations.includes(name)) ||
      first.onDemand.some((member) =>
        name.startsWith(member.startsWith('velaros:') ? `${member}/` : `velaros:system/${member}.`)
      )
  )
  assert.deepEqual([...frameOperations, ...deferred].toSorted(), listed.toSorted())
  assert(deferred.includes('velaros:system/store.get'))
  const sheet = await f.session.execute({
    source:
      "import {modules} from 'velaros:system'; export default (await modules.search({query:'createSpreadsheet'})).items[0].inputGuide",
  })
  assert.match(sheet.result.value, /interface OfficeSpreadsheetInput/)
  assert.match(sheet.result.value, /outputPath: string/)
  assert.match(sheet.result.value, /columns 自动写入表头，rows 只放数据/)
  assert.match(sheet.result.value, /exports: .*SpreadsheetSheetInput/)
  assert.ok(sheet.result.value.length <= 2400)
  const module = 'velaros:browser'
  const query = 'click'
  const lookup = await f.session.execute({
    source: `import {modules} from 'velaros:system'; export default await modules.search(${JSON.stringify({ module, query, limit: 1 })})`,
  })
  const [operation] = lookup.result.value.items
  assert.equal(operation.module, module)
  assert.equal(operation.operation, query)
  assert.equal(Object.hasOwn(operation, 'required'), false)
  assert.match(operation.inputGuide, /interface BrowserClickInput/)
  assert.match(operation.inputGuide, /target.*x.*y/)
  assert.doesNotMatch(operation.inputGuide, /interface BrowserActed/)
  assert.ok(operation.inputGuide.length < f.runtime.describe(module).declarations.length)
  assert.ok(
    operation.summary &&
      f.runtime.describe(module).operations[query].summary.startsWith(operation.summary)
  )
  const search = await f.session.execute({
    source:
      "import {modules} from 'velaros:system'; export default await modules.search({query:'store.get',limit:1})",
  })
  const [hit] = search.result.value.items
  assert.equal(hit.module, 'velaros:system')
  assert.equal(hit.operation, 'store.get')
  assert.match(hit.inputGuide, /function get/)
  const clicks = await f.session.execute({
    source:
      "import {modules} from 'velaros:system'; export default (await modules.search({query:'click'})).items.filter(i=>i.operation==='click')",
  })
  const exact = clicks.result.value
  assert.deepEqual(
    exact.map((i) => i.module),
    ['velaros:browser', 'velaros:computer']
  )
  assert.ok(exact.every((i) => i.inputGuide?.includes('function click')))
  assert.ok(exact.reduce((total, i) => total + i.inputGuide.length, 0) <= 4800)
  assert.deepEqual(hit.required, ['store', 'key'])
  assert.equal(hit.effects, 'none')
  assert.ok(hit.summary)
  const result = await f.session.execute({
    source: `import {modules} from 'velaros:system';export default (await modules.describe(${JSON.stringify({ module: hit.module, exports: [hit.operation] })})).declarations`,
  })
  assert.match(result.result.value, /get\(/)
  if (!frameOperations.includes('velaros:search/search')) {
    const reportContract = await f.session.execute({
      source: `import {modules} from 'velaros:system';
        export default await modules.describe({module: 'velaros:search'});`,
    })
    const { declarations, template } = reportContract.result.value
    assert.match(declarations, /function read\(/)
    assert.doesNotMatch(declarations, /function search\(/)
    assert.equal(template, '')
  }
})

test('INV-57 首帧后备包版本与执行进程实际工作区解析身份分别表达', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'runtime-package-shadow-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const directory = join(workspace, 'node_modules', 'execa')
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify({ name: 'execa', version: '0.0.1-workspace', main: 'index.cjs' })
  )
  await writeFile(join(directory, 'index.cjs'), 'module.exports = () => "workspace-export";')
  const frames = []
  const f = await fixture(
    t,
    await withProjectFixture(
      {
        model: driver(async function* (request) {
          frames.push(request)
          if (frames.length === 1) {
            yield turn(request, {
              execute: {
                source:
                  'import execa from "execa"; import {execa as hostExeca} from "velaros:npm/execa"; import {readFile} from "node:fs/promises"; const catalog=JSON.parse(await readFile(process.env.VELAROS_HOST_DIR+"/index.json","utf8")); const pkg=catalog.packages.find(p=>p.name==="execa"); console.log(JSON.stringify({value:execa(),hostExeca:typeof hostExeca,source:pkg.source,version:pkg.version,runtimeImport:pkg.runtimeImport,runtimeVersion:pkg.runtimeVersion}));',
              },
            })
            yield { type: 'finish', reason: 'stop' }
          } else yield* done(request)
        }),
      },
      { root: workspace }
    ),
    { cwd: workspace }
  )
  for await (const event of f.session.submit('Inspect the workspace package identity'))
    assert.notEqual(event.type, 'error', JSON.stringify(event))
  const hint = inventory(frames[0]).packages.find((item) => item.name === 'execa')
  assert.equal(
    hint.fallbackVersion,
    nodeRuntimePackages.defaults().find((p) => p.name === 'execa').version
  )
  assert.equal(Object.hasOwn(hint, 'version'), false)
  assert.equal(hint.runtimeImport, 'velaros:npm/execa')
  const tree = inventory(frames[0]).workflow
  const run = tree.execute.branches.find(({ id }) => id === 'platform/dev-run')
  if (f.session.executionRunner.interpreters?.includes('bash')) assert.equal(run, undefined)
  else assert.match(run.guidance, /execa/)
  const edit = routes(tree.execute, 'velaros:project', 'commit').find(
    ({ id }) => id === 'platform/project'
  )
  assert.match(edit.guidance, /velaros:project/)
  assert.doesNotMatch(JSON.stringify(tree), /platform\/(execa|ripgrep)/)
  const history = JSON.stringify(frames[1].history)
  for (const value of [
    'workspace-export',
    '0.0.1-workspace',
    'source',
    'runtimeVersion',
    'hostExeca',
  ])
    assert.ok(history.includes(value), value)
})

test('INV-57 环境引子读取所选 Skill 和损坏包的实际状态，元数据租约完整释放', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'runtime-primer-packages-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  for (const name of ['primer-package', 'primer-broken']) {
    await mkdir(join(directory, 'node_modules', name), { recursive: true })
    await writeFile(
      join(directory, 'node_modules', name, 'package.json'),
      name === 'primer-broken' ? '{broken' : JSON.stringify({ name, version: '2.3.4' })
    )
  }
  let acquired = 0
  let released = 0
  const frames = []
  const f = await fixture(t, {
    node: {
      cwd: directory,
      directory: join(directory, 'runs'),
      execute: () => assert.fail('primer launched a process'),
      acquireRuntime: async () => {
        acquired++
        return {
          environment: {
            id: 'selected-skills',
            packages: ['primer-package', 'primer-broken'].map((name) => ({
              name,
              version: 'old-metadata',
              directory,
              skill: 'fixture-skill',
            })),
            skills: [
              {
                name: 'fixture-skill',
                version: '3.0.0',
                description: '解析科学数据',
                directory,
                packages: ['primer-package'],
                capabilities: [],
              },
            ],
          },
          binDirectories: [],
          release: async () => {
            released++
          },
        }
      },
    },
    model: driver(async function* (request) {
      frames.push(request)
      yield* done(request)
    }),
  })
  for await (const event of f.session.submit('Explain available dependencies'))
    assert.notEqual(event.type, 'error', JSON.stringify(event))
  const first = inventory(frames[0])
  assert.equal(
    first.packages.find((item) => item.name === 'primer-package').fallbackVersion,
    '2.3.4'
  )
  assert.ok(first.packages.find((item) => item.name === 'primer-broken').error)
  assert.deepEqual(first.skills, [
    { name: 'fixture-skill', version: '3.0.0', description: '解析科学数据' },
  ])
  assert.ok(acquired > 0)
  assert.equal(acquired, released)
})

test('INV-57 环境清单读取失败仍交付能力和诊断，不阻断模型请求', async (t) => {
  const frames = []
  const f = await fixture(t, {
    node: {
      cwd: process.cwd(),
      directory: join(tmpdir(), 'unused-primer-runs'),
      execute: () => assert.fail('primer launched a process'),
      acquireRuntime: async () => {
        throw new Error('fixture inventory unavailable')
      },
    },
    model: driver(async function* (request) {
      frames.push(request)
      yield* done(request)
    }),
  })
  for await (const event of f.session.submit('Diagnose my environment'))
    assert.notEqual(event.type, 'error', JSON.stringify(event))
  assert.match(inventory(frames[0]).npm.error, /fixture inventory unavailable/)
  assert.ok(inventory(frames[0]).capabilities.length > 0)
})

test('INV-57 大目录遵守展示预算并保留完整数量，常规环境保留用途与版本', () => {
  const full = {
    capabilities: Array.from({ length: 40 }, (_, i) => ({
      module: `example:module-${i}`,
      summary: '用途说明'.repeat(100),
      stage: 'execute',
      operations: { read: '读取已有材料', write: '提交新内容' },
    })),
    packages: Array.from({ length: 128 }, (_, i) => ({
      name: `package-${i}`,
      fallbackVersion: '1.2.3',
    })),
    skills: [{ name: 'test-skill', version: '1', description: 'skill 用途' }],
    totals: { capabilities: 40, packages: 128, skills: 1 },
  }
  const limited = boundedInventory(full, 1500)
  assert.ok(JSON.stringify(presentInventory(limited)).length <= 1500)
  assert.deepEqual(limited.totals, full.totals)
  assert.ok(
    limited.capabilities.length > 0 && limited.capabilities.length < full.capabilities.length
  )
  assert.ok(limited.packages.length < full.packages.length)
  for (const capability of limited.capabilities)
    assert.deepEqual(Object.keys(capability.operations), ['read', 'write'])
  assert.equal(full.capabilities.length, 40)
  assert.equal(full.packages.length, 128)
})

test('INV-57 折叠长指引时保留分支、默认资源和可导入包', () => {
  const guide = `const value = ${JSON.stringify('原始内容'.repeat(120))};\nconsole.log(value);`
  const resource = { id: 'kept', summary: '默认资源', default: true, input: { choice: 'kept' } }
  const optional = { id: 'optional', summary: '可选资源'.repeat(42) }
  const inventory = {
    capabilities: [],
    packages: [{ name: 'example', fallbackVersion: '1.0.0' }],
    skills: [],
    branches: [
      {
        id: 'example/route',
        stage: 'execute',
        when: '生成资料',
        guidance: guide,
        resources: [optional, resource],
      },
    ],
    totals: { capabilities: 0, packages: 1, skills: 0, branches: 1 },
  }
  const full = boundedInventory(inventory, 4096)
  assert.equal(full.branches[0].guidance, guide)
  const compactSize = JSON.stringify(
    presentInventory({
      ...full,
      branches: [{ ...full.branches[0], guidance: undefined }],
    })
  ).length
  const limited = boundedInventory(inventory, compactSize)
  assert.equal(limited.branches[0].guidance, undefined)
  assert.deepEqual(limited.branches[0].resources, [optional, resource])
  assert.deepEqual(limited.packages, full.packages)
  const minimalSize = JSON.stringify(
    presentInventory({
      ...full,
      packages: [],
      branches: [{ ...full.branches[0], guidance: undefined, resources: [resource] }],
    })
  ).length
  const minimal = boundedInventory(inventory, minimalSize)
  assert.deepEqual(minimal.branches[0].resources, [resource])
  assert.equal(minimal.branches[0].resourcesTotal, 2)
  assert.equal(inventory.branches[0].guidance, guide)
})

test('INV-57 Feature resources share one description and many preferences fit the live budget', () => {
  const resources = Array.from({ length: 100 }, (_, i) => ({
    id: 'skill-' + i,
    summary: '技术说明'.repeat(10),
    default: true,
  }))
  const result = boundedInventory(
    {
      skills: [
        ...resources.map(({ id, summary }) => ({ name: id, version: '1', description: summary })),
        { name: 'separate', description: 'Node only', version: '1' },
      ],
      packages: [],
      capabilities: [
        {
          module: 'velaros:features',
          stage: 'investigate',
          summary: 'Feature',
          operations: { load: 'Read' },
        },
      ],
      branches: [
        ...Array.from({ length: 30 }, (_, i) => ({
          id: 'host/guide-' + i,
          live: true,
          stage: 'execute',
          when: 'other',
        })),
        {
          id: 'host/skills',
          stage: 'investigate',
          live: true,
          when: 'use',
          use: { module: 'velaros:features', operation: 'load' },
          resources,
        },
      ],
      totals: { branches: 31, liveBranches: 31, capabilities: 1, skills: 101, packages: 0 },
    },
    4096,
    '使用 skill-99'
  )
  assert.deepEqual(
    result.skills.map((skill) => skill.name),
    ['separate']
  )
  assert.equal(result.branches[0].resources[0].id, 'skill-99')
  assert.equal(result.branches[0].resourcesTotal, 100)
  assert.ok(JSON.stringify(inventoryForFrame(presentInventory(result), true)).length <= 1024)
})

test('INV-57 a busy live plugin index retains current task guidance without altering the static prefix', () => {
  const guidance = 'context: ' + 'x'.repeat(760)
  const live = (text) => {
    const branches = [
      ...Array.from({ length: 40 }, (_, i) => ({
        id: 'feature/' + i,
        stage: 'execute',
        live: true,
        when: 'optional',
      })),
      { id: 'task/ready', stage: 'orient', when: 'now', live: true, guidance: text },
    ]
    return presentInventory(
      boundedInventory(
        {
          capabilities: [],
          skills: [],
          packages: [],
          branches,
          totals: {
            capabilities: 0,
            skills: 0,
            packages: 0,
            branches: branches.length,
            liveBranches: branches.length,
          },
        },
        4096
      )
    )
  }
  const current = live(guidance)
  const dynamic = inventoryForFrame(current, true)
  assert.equal(dynamic.workflow.orient.branches[0].guidance, guidance)
  assert.ok(JSON.stringify(dynamic).length <= 1024)
  const oversized = live(guidance.repeat(3))
  assert.equal(inventoryForFrame(oversized, true).workflow.orient.branches[0].guidance, undefined)
  assert.deepEqual(inventoryForFrame(current, false), inventoryForFrame(oversized, false))
})

test('INV-57 changing live resources does not reduce the stable capability index', () => {
  const maxChars = 3600
  const use = { module: 'host:features', operation: 'load' }
  const base = {
    capabilities: [
      {
        module: use.module,
        stage: 'investigate',
        summary: 'Find resources',
        operations: { load: 'Load one resource', a: 'a', b: 'b', c: 'c', d: 'd', e: 'e' },
      },
      {
        module: 'velaros:system',
        member: 'modules',
        stage: 'investigate',
        summary: 'Discovery',
        operations: { list: 'List', search: 'Search', describe: 'Describe' },
      },
    ],
    packages: [{ name: 'execa', fallbackVersion: '1.0.0' }],
    skills: [],
    branches: [{ id: 'platform/tool', stage: 'execute', when: 'Run a program' }],
    totals: { capabilities: 2, packages: 1, skills: 0, branches: 1 },
  }
  const withLive = {
    ...base,
    branches: [
      ...base.branches,
      {
        id: 'host/feature',
        live: true,
        stage: 'investigate',
        use,
        when: 'Find a matching resource',
        resources: Array.from({ length: 40 }, (_, index) => ({
          id: `asset-${index}`,
          summary: 'A long live description '.repeat(20),
          ...(index === 39 ? { default: true } : {}),
        })),
      },
    ],
    totals: { ...base.totals, branches: 2, liveBranches: 1 },
  }
  const baseline = presentInventory(boundedInventory(base, maxChars))
  const projected = presentInventory(boundedInventory(withLive, maxChars))
  assert.equal(baseline.workflow.investigate.capabilities[0].operationCount, 6)
  assert.deepEqual(baseline.workflow.investigate.capabilities[0].operations, {})
  assert.deepEqual(inventoryForFrame(projected, false), baseline)
  const live = inventoryForFrame(projected, true)
  assert.ok(JSON.stringify(live).length <= maxChars / 4)
  const [route] = routes(live.workflow.investigate, use.module, use.operation)
  assert.ok(route.resources.some((item) => item.id === 'asset-39'))
  assert.ok(route.resources.length < 40)
  assert.equal(route.resourcesTotal, 40)
})

test('base instructions stay small while authorized packages are discoverable on demand', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'runtime-domain-guidance-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  for (const project of [false, true]) {
    let instructions
    const f = await fixture(
      t,
      await withProjectFixture(
        {
          model: driver(async function* (request) {
            instructions = withoutProjectTools(request.instructions)
            yield* done(request)
          }),
        },
        { root: workspace, enabled: project }
      ),
      { cwd: workspace }
    )
    for await (const event of f.session.submit('Translate 今天晴天.'))
      assert.notEqual(event.type, 'error')
    assert.match(instructions, /Node.js/)
    assert.match(instructions, /index.json/)
    const prefixChars = instructions.split('完整响应全部校验后才执行')[0].length
    assert(
      prefixChars <=
        InstructionReviewBudgets.prefixChars +
          InstructionReviewBudgets.workflowChars +
          (project ? InstructionReviewBudgets.projectChars : 0),
      `instruction prefix has ${prefixChars} characters`
    )
    assert(
      instructions.length <=
        InstructionReviewBudgets.fullChars +
          InstructionReviewBudgets.workflowChars +
          (project ? InstructionReviewBudgets.projectChars : 0),
      'review full control semantics growth'
    )
    const result = await f.session.execute({
      source: `import {readFile} from 'node:fs/promises'; const catalog=JSON.parse(await readFile(process.env.VELAROS_HOST_DIR+'/index.json','utf8')); export default catalog.capabilities.some(item=>item.module==='velaros:project');`,
    })
    assert.equal(result.result.value, project)
  }
})

test('the work tree exposes Feature only when the module is mounted', async (t) => {
  for (const available of [false, true]) {
    let instructions
    let firstFrame
    const module = createCapabilityModule({
      surface: VelarFeaturesModule,
      instanceId: 'feature-hints',
      implementation: Object.fromEntries(
        VelarFeaturesModule.methods.map((name) => [
          name,
          () => assert.fail('discovery invoked Feature'),
        ])
      ),
      context: () => assert.fail('discovery requested Feature context'),
    })
    const f = await fixture(t, {
      modules: available ? [module] : [],
      model: driver(async function* (request) {
        instructions = withoutProjectTools(request.instructions)
        firstFrame ??= inventory(request)
        yield* done(request)
      }),
    })
    for await (const event of f.session.submit('Describe available task methods.'))
      assert.notEqual(event.type, 'error')
    assert.equal(
      firstFrame.capabilities.some(
        (item) =>
          item.module === 'velaros:features' &&
          item.operationCount === VelarFeaturesModule.methods.length
      ),
      available
    )
    assert.match(instructions, /skills 的 directory\/instructions/)
    assert.doesNotMatch(instructions, /velaros:skills/)
  }
})

test('the work tree exposes only available collaboration and search capabilities without their contracts', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'runtime-capability-hints-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  await writeFile(join(workspace, 'entry.ts'), 'export const value = 1\n')
  for (const agents of [false, true]) {
    for (const search of [false, true]) {
      let instructions
      let firstFrame
      const model = driver(async function* (request) {
        instructions = withoutProjectTools(request.instructions)
        firstFrame ??= inventory(request)
        yield* done(request)
      })
      const f = await fixture(
        t,
        await withProjectFixture(
          {
            model,
            ...(agents
              ? {
                  agents: {
                    profiles: { worker: { model, modules: [] } },
                    concurrency: 1,
                    maxChildren: 1,
                  },
                }
              : {}),
            ...(search
              ? {
                  search: {
                    model,
                    defaultProfile: 'standard',
                    profiles: {
                      standard: {
                        modelCalls: 4,
                        modelTokens: 120000,
                        finalizationTokens: 20000,
                        timeoutMs: 20000,
                        callTimeoutMs: 2000,
                        finalizationMs: 3000,
                        outputTokens: 2048,
                        projectionChars: 48000,
                        sourceQueries: 8,
                        candidates: 32,
                        reads: 8,
                        readBytes: 64000,
                      },
                    },
                  },
                }
              : {}),
          },
          { root: workspace, codeIndex: unavailableCodeIndex }
        ),
        { cwd: workspace }
      )
      for await (const event of f.session.submit('Explain the current task.'))
        assert.notEqual(event.type, 'error')
      assert.equal(
        firstFrame.capabilities.some((item) => item.module === 'velaros:agents'),
        agents
      )
      const searchCard = firstFrame.capabilities.find((item) => item.module === 'velaros:search')
      assert.ok(searchCard?.operations.read)
      assert.equal(
        routes(firstFrame.workflow.investigate, 'velaros:search', 'search').some(
          ({ id }) => id === 'platform/advanced-search'
        ),
        Object.hasOwn(searchCard.operations, 'search')
      )
      assert(!instructions.includes('velaros:context-materials'))
      assert.doesNotMatch(instructions, /export function|AgentStartInput|SearchRequest/)
      const prefixChars = instructions.split('完整响应全部校验后才执行')[0].length
      assert(
        prefixChars <=
          InstructionReviewBudgets.prefixChars +
            InstructionReviewBudgets.workflowChars +
            InstructionReviewBudgets.projectChars,
        `instruction prefix has ${prefixChars} characters`
      )
      assert(
        instructions.length <=
          InstructionReviewBudgets.fullChars +
            InstructionReviewBudgets.workflowChars +
            InstructionReviewBudgets.projectChars,
        'review full control semantics growth'
      )
    }
  }
})

test('project batch transformations reuse actual read targets and preserve source formatting', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'runtime-bound-batch-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const originals = new Map([
    ['main.py', 'def status():\n\t"""pending 🌈"""\n\treturn "pending"\n'],
    ['main.ts', 'export const status = "pending"\r\n\r\n// 🌈\r\n'],
    ['main.json', '{\n  "status": "pending",\n  "path": "C:\\\\temp"\n}\n'],
    ['main.md', '# pending\n\n\n    pending 🌈\n'],
    ['other.py', "class Status:\n\n    state = 'pending'\n\n"],
    ['other.ts', '// pending\nexport const mark = `pending`;\n'],
  ])
  for (const [name, text] of originals) await writeFile(join(workspace, name), text)
  const paths = [...originals.keys()]
  const frames = []
  const f = await fixture(
    t,
    await withProjectFixture(
      {
        residentModules: [{ module: 'velaros:project', exports: ['inspect', 'commit'] }],
        model: driver(async function* (request) {
          frames.push(request)
          if (frames.length === 1) {
            yield turn(request, {
              execute: {
                source: `import {commit} from 'velaros:project';import {readFile} from 'node:fs/promises';import {output} from 'velaros';
const changes=await Promise.all(${JSON.stringify(paths)}.map(async path=>{const before=await readFile(path);return {path,before,after:before.toString('utf8').replaceAll('pending','ready')};}));
const change=await commit({changes});
if(change.status!=='applied')throw Error(JSON.stringify(change));
output({status:change.status,changeRef:change.changeRef,files:change.changedFiles});`,
              },
            })
            yield { type: 'finish', reason: 'stop' }
          } else yield* done(request)
        }),
      },
      { root: workspace }
    ),
    { cwd: workspace }
  )
  for await (const event of f.session.submit('Update the six related status files atomically.'))
    assert.notEqual(event.type, 'error', JSON.stringify(event))
  assert.equal(frames.length, 2)
  assert.match(frames[0].instructions, /index.json/)
  assert.doesNotMatch(frames[0].instructions, /export function commit/)
  for (const [name, original] of originals)
    assert.equal(
      await readFile(join(workspace, name), 'utf8'),
      original.replaceAll('pending', 'ready')
    )
})

test('INV-43 trusted host instructions reach actual requests and traces; reopen uses current product settings', async (t) => {
  const frames = []
  const model = driver(async function* (request) {
    frames.push(request)
    yield* done(request)
  })
  const f = await fixture(t, { model, instructions: 'host-language-first' })
  const events = []
  for await (const event of f.session.submit('user-text-only')) events.push(event)
  assert.match(frames[0].instructions, /host-language-first/)
  assert.match(frames[0].instructions, /Node.js/)
  assert.match(frames[0].protocol, /当前帧标记/)
  const turn = events.find((event) => event.type === 'turn')
  const trace = await f.session.trace(turn.turnId)
  const manifests = trace.records.filter(
    (record) =>
      record.title === 'runtime:instruction-manifest' &&
      trace.request.sources.some(
        (ref) => ref.sessionId === record.ref.sessionId && ref.id === record.ref.id
      )
  )
  assert.equal(manifests.length, 1)
  assert.equal(JSON.parse(manifests[0].body).text, frames[0].instructions)
  await f.runtime.close()
  const reopened = await createRuntime({
    storage: await createTestStorage(f.dataDir),
    model,
    instructions: 'host-language-second',

    context: { maintenance: false },
  })
  try {
    const session = await reopened.openSession('main')
    for await (const event of session.submit('next user text')) assert.notEqual(event.type, 'error')
    assert.match(frames.at(-1).instructions, /host-language-second/)
    assert.doesNotMatch(frames.at(-1).instructions, /host-language-first/)
  } finally {
    await reopened.close()
  }
})

test('host instructions are budgeted before the provider is called', async (t) => {
  let calls = 0
  const estimates = []
  const model = {
    ...driver(async function* (request) {
      calls++
      yield* done(request)
    }),
    estimate: async (request) => {
      estimates.push(request.instructions)
      return {
        tokens: request.instructions.includes('large-host-setting') ? 200000 : 1000,
        precision: 'exact',
        basis: 'instruction-sensitive',
      }
    },
  }
  const f = await fixture(t, { model, instructions: 'large-host-setting' })
  const events = []
  for await (const event of f.session.submit('small user input')) events.push(event)
  assert.equal(calls, 0)
  assert(estimates.some((text) => text.includes('large-host-setting')))
  assert.equal(events.at(-1).status, 'context_blocked')
})

test('repair requests retain host instructions without accepting malformed responses', async (t) => {
  const frames = []
  const f = await fixture(t, {
    instructions: 'host-repair-setting',
    model: driver(async function* (request) {
      frames.push(request)
      if (frames.length === 1) {
        yield { type: 'text', text: ' ' }
        yield { type: 'finish', reason: 'stop' }
      } else yield* done(request)
    }),
  })
  const events = []
  for await (const event of f.session.submit('answer')) events.push(event)
  assert.equal(events.at(-1).status, 'completed')
  assert(events.some((event) => event.type === 'rejected'))
  assert(frames.length >= 2)
  assert(frames.every((frame) => frame.instructions.includes('host-repair-setting')))
})

test('invalid host instruction configuration is rejected before runtime activation', async () => {
  await assert.rejects(createRuntime({ instructions: { text: 'invalid' } }), /instructions/)
})

test('legacy resident hints leave complete contracts in the on-demand directory', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'runtime-resident-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const frames = []
  const model = driver(async function* (request) {
    frames.push(request)
    yield* done(request)
  })
  const f = await fixture(
    t,
    await withProjectFixture(
      {
        model,
        residentModules: [{ module: 'velaros:project' }, { module: 'velaros:not-mounted' }],
      },
      { root: workspace }
    ),
    { cwd: workspace }
  )
  for await (const event of f.session.submit('read the readme'))
    assert.notEqual(event.type, 'error')
  const declarations = f.runtime.describe('velaros:project').declarations
  assert.match(frames[0].instructions, /index.json/)
  assert.ok(!frames[0].instructions.includes(declarations))
  assert.doesNotMatch(frames[0].instructions, /velaros:not-mounted/)
})

test('INV-85 packages execute by name and templates remain discoverable with a stable instruction prefix', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'runtime-resident-template-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  await writeFile(join(workspace, 'sample.txt'), 'before\n')
  const frames = []
  const widgets = []
  const f = await fixture(
    t,
    await withProjectFixture(
      {
        widgets: { show: async (widget) => widgets.push(widget) },
        residentModules: [{ module: 'velaros:project' }, { module: 'velaros:widget' }],
        model: driver(async function* (request) {
          frames.push(request)
          for (const module of ['velaros:project', 'velaros:widget']) {
            const description = f.runtime.describe(module)
            assert(!request.instructions.includes(description.declarations))
            assert(!request.instructions.includes(description.template))
          }
          if (frames.length === 1) {
            yield turn(request, {
              execute: {
                source: `import {inspect,commit} from 'velaros:project';import {show} from 'velaros:widget';import {output} from 'velaros';
output(await commit({changes:[{path:'sample.txt',oldText:'before',newText:'after'}]}));
output(await inspect({}));
await show({title:'Result',code:'<svg xmlns="http://www.w3.org/2000/svg"><text>after</text></svg>'});`,
              },
            })
            yield { type: 'finish', reason: 'stop' }
          } else if (frames.length === 2) {
            assert.match(modelText(request), /after/)
            assert.equal(widgets.length, 1)
            yield turn(request, {
              execute: {
                source:
                  "import {modules} from 'velaros:system';import {output} from 'velaros';output((await modules.describe({module:'velaros:project',exports:['commit'],template:true})).template,{type:'code'});",
              },
            })
            yield { type: 'finish', reason: 'stop' }
          } else {
            assert.equal(frames.length, 3)
            assert(modelText(request).includes(f.runtime.describe('velaros:project').template))
            yield* done(request)
          }
        }),
      },
      { root: workspace }
    ),
    { cwd: workspace }
  )
  const events = []
  for await (const event of f.session.submit(
    'Change before to after, show it, then read the edit example'
  ))
    events.push(event)
  assert.equal(events.at(-1).status, 'completed')
  assert.equal(await readFile(join(workspace, 'sample.txt'), 'utf8'), 'after\n')
  assert.equal(widgets.length, 1)
  assert.match(widgets[0].code, /after/)
  assert(frames.every((frame) => frame.instructions === frames[0].instructions))
  const trace = await f.runtime.trace('main', { fullContent: true })
  assert(
    trace.turns.every(
      (turn) =>
        JSON.parse(turn.request.body).requestAudit.requestFingerprint.systemHash ===
        JSON.parse(trace.turns[0].request.body).requestAudit.requestFingerprint.systemHash
    )
  )
})

test('INV-85 template hints keep instructions small for whole and selected package declarations', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'runtime-resident-template-explicit-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  for (const residentModules of [
    [{ module: 'velaros:project', template: false }],
    [
      { module: 'velaros:project', template: false },
      { module: 'velaros:project', exports: ['commit'], template: true },
      { module: 'velaros:project', template: true },
    ],
    [{ module: 'velaros:project', exports: ['commit'], template: true }],
  ]) {
    let instructions
    const f = await fixture(
      t,
      await withProjectFixture(
        {
          residentModules,
          model: driver(async function* (request) {
            instructions = request.instructions
            yield* done(request)
          }),
        },
        { root: workspace }
      ),
      { cwd: workspace }
    )
    for await (const event of f.session.submit('Ready')) assert.notEqual(event.type, 'error')
    const template = f.runtime.describe('velaros:project').template
    assert.equal(instructions.split(template).length - 1, 0)
  }
})

test('INV-85 resident template flags reject nonboolean configuration before activation', async () => {
  for (const template of [null, 'true', 1, {}, []])
    await assert.rejects(
      createRuntime({ residentModules: [{ module: 'velaros:project', template }] }),
      { code: 'VALIDATION' }
    )
})

test('INV-57 the on-demand catalog contains every authorized package and complete declarations', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'runtime-importable-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const f = await fixture(
    t,
    await withProjectFixture(
      {},
      { root: workspace, codeIndex: unavailableCodeIndex, images: true }
    ),
    { cwd: workspace }
  )
  await f.session.context.append({ kind: 'user', body: 'Inspect authorized packages' })
  const result = await f.session.execute({
    source: `
    import {readFile} from 'node:fs/promises'; import {join} from 'node:path';
    const dir=process.env.VELAROS_HOST_DIR; const entries=JSON.parse(await readFile(join(dir,'index.json'),'utf8'));
    export default await Promise.all(['velaros:project','velaros:code','velaros:images'].map(async name=>{
      const entry=entries.capabilities.find(item=>item.module===name);
      const types=await readFile(join(dir,entry.documentation),'utf8');
      return {name,summary:entry.summary,types:types.includes('export function')};
    }));`,
  })
  assert.equal(result.result.failed, undefined, JSON.stringify(result))
  assert.equal(result.result.value.length, 3)
  for (const item of result.result.value) {
    assert(item.types)
    assert.equal(item.summary, f.runtime.describe(item.name).summary)
  }
})

test('resident modules must be a list of module names', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'runtime-resident-invalid-'))
  const storage = await createTestStorage(dataDir)
  try {
    await assert.rejects(
      createRuntime({
        storage,
        residentModules: 'velaros:project',
      }),
      { code: 'VALIDATION' }
    )
  } finally {
    await storage.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('INV-67 selected package hints allow execution on the first response without loading types into instructions', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'runtime-resident-export-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  await writeFile(join(workspace, 'sample.txt'), 'before\n')
  const frames = []
  const f = await fixture(
    t,
    await withProjectFixture(
      {
        residentModules: [
          { module: 'velaros:project', exports: ['inspect'] },
          { module: 'velaros:project', exports: ['commit'] },
          { module: 'velaros:project', exports: ['commit'] },
          { module: 'velaros:not-mounted', exports: ['anything'] },
        ],
        model: driver(async function* (request) {
          frames.push(request)
          if (frames.length === 1) {
            yield turn(request, {
              execute: {
                source: `import {inspect,commit} from 'velaros:project';import {output} from 'velaros';
const change=await commit({changes:[{path:'sample.txt',oldText:'before',newText:'after'}]});
output(change);output(await inspect({}));`,
              },
            })
            yield { type: 'finish', reason: 'stop' }
          } else yield* done(request)
        }),
      },
      { root: workspace }
    ),
    { cwd: workspace }
  )
  const events = []
  for await (const event of f.session.submit('Change before to after and read the result'))
    events.push(event)
  assert.equal(events.at(-1).status, 'completed')
  assert.equal(frames.length, 2)
  assert.equal(await readFile(join(workspace, 'sample.txt'), 'utf8'), 'after\n')
  assert.match(modelText(frames[1]), /after/)
  assert.match(frames[0].instructions, /index.json/)
  assert.doesNotMatch(frames[0].instructions, /export function (inspect|commit)/)
  assert.equal(frames[1].instructions, frames[0].instructions)
})

test('INV-67 duplicate legacy package hints do not duplicate instructions or restrict real imports', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'runtime-resident-whole-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const frames = []
  const f = await fixture(
    t,
    await withProjectFixture(
      {
        residentModules: [
          { module: 'velaros:project', exports: ['commit'] },
          { module: 'velaros:project' },
          { module: 'velaros:project' },
        ],
        model: driver(async function* (request) {
          frames.push(request)
          yield* done(request)
        }),
      },
      { root: workspace }
    ),
    { cwd: workspace }
  )
  for await (const event of f.session.submit('Ready')) assert.notEqual(event.type, 'error')
  assert.equal(frames[0].instructions.split('常驻模块 velaros:project 的声明').length - 1, 0)
  assert.doesNotMatch(frames[0].instructions, /常驻导出 velaros:project/)
  const invalid = await createRuntime(
    await withProjectFixture(
      {
        storage: await createTestStorage(join(f.dataDir, 'invalid')),
        residentModules: [
          { module: 'velaros:project' },
          { module: 'velaros:project', exports: ['nonexistent'] },
        ],
        model: driver(async function* (request) {
          yield* done(request)
        }),
      },
      { root: workspace }
    )
  )
  try {
    const session = await invalid.openSession('invalid')
    await session.context.append({ kind: 'user', body: 'Check invalid package export' })
    await assert.rejects(
      session.execute({
        source: "import {nonexistent} from 'velaros:project'; nonexistent();",
      }),
      (error) => {
        assert.equal(error.code, 'SCRIPT_CHECK')
        assert.equal(error.executed, false)
        assert.match(JSON.stringify(error.diagnostics), /nonexistent/)
        assert(error.draftRef)
        return true
      }
    )
  } finally {
    await invalid.close()
  }
})

test('INV-67 invalid selected resident configuration is rejected before activation', async () => {
  for (const value of [
    null,
    3,
    {},
    'velaros:project',
    { module: '', exports: ['commit'] },
    { module: 'velaros:project', exports: [''] },
    { module: 'velaros:project', exports: 'edit' },
    { module: 'velaros:project', exports: [] },
    { module: 'velaros:project', exports: Array(65).fill('edit') },
  ]) {
    await assert.rejects(createRuntime({ residentModules: [value] }), { code: 'VALIDATION' })
  }
})

test('INV-67 on-demand package declarations leave the default request capacity available', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'runtime-resident-budget-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  let calls = 0
  const estimates = []
  const f = await fixture(
    t,
    await withProjectFixture(
      {
        residentModules: [{ module: 'velaros:project', exports: ['commit'] }],
        model: {
          ...driver(async function* (request) {
            calls++
            yield* done(request)
          }),
          estimate: async (request) => {
            estimates.push(request.instructions)
            return {
              tokens: request.instructions.includes('export function commit(') ? 200000 : 1000,
              precision: 'exact',
              basis: 'resident-sensitive',
            }
          },
        },
      },
      { root: workspace }
    ),
    { cwd: workspace }
  )
  const events = []
  for await (const event of f.session.submit('small user input')) events.push(event)
  assert.equal(calls, 1)
  assert(estimates.every((text) => !text.includes('export function commit(')))
  assert.equal(events.at(-1).status, 'completed')
})

test('every frame carries the local clock and host environment entries in runtime.environment', async (t) => {
  const frames = []
  const f = await fixture(t, {
    model: driver(async function* (request) {
      frames.push(request)
      yield* done(request)
    }),
    environment: () => ({ os: 'macOS 26.3.1 (arm64)', time: 'host-cannot-override' }),
  })
  for await (const event of f.session.submit('what time is it'))
    assert.notEqual(event.type, 'error')
  const environment = JSON.parse(frames[0].materials[0].text).partitions.runtime.environment
  assert.equal(environment.os, 'macOS 26.3.1 (arm64)')
  assert.equal(environment.arch, process.arch)
  assert.match(environment.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/)
  assert(Math.abs(Date.parse(environment.time) - Date.now()) < 60_000)
  assert.match(environment.localTime, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [A-Z][a-z]+day$/)
  assert.equal(environment.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone)
  assert.deepEqual(JSON.parse(frames[0].dynamic.text).runtime.environment, environment)
  assert.doesNotMatch(frames[0].compiledPrompt, /macOS 26\.3\.1|"executionTime"/)
  assert.match(frames[0].instructions, /Node.js/)
})

test('a failing host environment drops only its own entries and the run goes on', async (t) => {
  const frames = []
  const f = await fixture(t, {
    model: driver(async function* (request) {
      frames.push(request)
      yield* done(request)
    }),
    environment: () => {
      throw new Error('probe failed')
    },
  })
  const events = []
  for await (const event of f.session.submit('answer')) events.push(event)
  assert.equal(events.at(-1).status, 'completed')
  const environment = JSON.parse(frames[0].materials[0].text).partitions.runtime.environment
  const { arch, os, localTime, time, timezone } = environment
  assert.equal(arch, process.arch)
  assert.equal(os, process.platform)
  assert.ok(localTime && time && timezone)
})

test('environment must be a function returning host entries', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'runtime-environment-invalid-'))
  const storage = await createTestStorage(dataDir)
  try {
    await assert.rejects(createRuntime({ storage, environment: { os: 'macOS' } }), {
      code: 'VALIDATION',
    })
  } finally {
    await storage.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('the frame clock writes the zone offset and weekday of the host time zone', () => {
  const zone = process.env.TZ
  const instant = new Date('2026-09-24T18:11:57Z')
  try {
    for (const [tz, time, localTime] of [
      ['Asia/Shanghai', '2026-09-25T02:11:57+08:00', '2026-09-25 02:11:57 Friday'],
      ['America/New_York', '2026-09-24T14:11:57-04:00', '2026-09-24 14:11:57 Thursday'],
      ['Asia/Kolkata', '2026-09-24T23:41:57+05:30', '2026-09-24 23:41:57 Thursday'],
    ]) {
      process.env.TZ = tz
      // ICU 可能给出同一时区的规范别名（Asia/Kolkata → Asia/Calcutta），时区名以它为准
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
      assert.deepEqual(frameEnvironment(undefined, instant), {
        os: process.platform,
        arch: process.arch,
        time,
        localTime,
        timezone,
      })
    }
  } finally {
    if (typeof zone === 'string') process.env.TZ = zone
    else delete process.env.TZ
  }
})

test('workflow shows registered resources on the first request and removes them after unregistering', async (t) => {
  const frames = []
  let allowFeature = true
  const feature = createCapabilityModule({
    surface: VelarFeaturesModule,
    instanceId: 'workflow-feature',
    implementation: Object.fromEntries(
      VelarFeaturesModule.methods.map((name) => [
        name,
        () => assert.fail('discovery invoked Feature'),
      ])
    ),
    context: () => assert.fail('discovery requested Feature context'),
  })
  const f = await fixture(t, {
    modules: [feature],
    moduleAccess: (_sessionId, module) => module !== 'velaros:features' || allowFeature,
    model: driver(async function* (request) {
      frames.push(request)
      yield* done(request)
    }),
  })
  const unregister = f.runtime.registerWorkflow('product', (request) => {
    assert.equal(request.sessionId, 'main')
    assert.equal(request.audience, 'main')
    return [
      {
        id: 'feature',
        stage: 'investigate',
        when: 'Advance a product task',
        use: { module: 'velaros:features', operation: 'load' },
        resources: [{ id: 'asset-review', summary: 'Review design assets before delivery' }],
      },
      {
        id: 'denied',
        stage: 'execute',
        when: 'must not be serialized',
        use: { module: 'product:private', operation: 'generate' },
      },
    ]
  })
  assert.throws(() => f.runtime.registerWorkflow('product', () => []), { code: 'CONFLICT' })
  for await (const event of f.session.submit('Start the project'))
    assert.notEqual(event.type, 'error')
  const first = inventory(frames[0])
  const featureBranch = routes(first.workflow.investigate, 'velaros:features', 'load').find(
    ({ id }) => id === 'product/feature'
  )
  assert.equal(featureBranch?.resources[0].id, 'asset-review')
  const live = JSON.parse(frames[0].dynamic.text).runtime.inventory
  assert.equal(
    routes(live.workflow.investigate, 'velaros:features', 'load')[0].id,
    'product/feature'
  )
  assert.equal(live.workflow.investigate.capabilities[0].operations.load.summary, undefined)
  assert.ok(!first.workflow.investigate.branches.some(({ id }) => id === 'product/feature'))
  assert.doesNotMatch(frames[0].compiledPrompt, /asset-review|product\/feature/)
  assert.ok(
    Object.hasOwn(
      first.workflow.investigate.capabilities.find((item) => item.module === 'velaros:features')
        .operations,
      'load'
    )
  )
  assert.doesNotMatch(JSON.stringify(first), /product:private|must not be serialized/)
  allowFeature = false
  for await (const event of f.session.submit('Use current grants'))
    assert.notEqual(event.type, 'error')
  assert.doesNotMatch(JSON.stringify(inventory(frames.at(-1))), /velaros:features|asset-review/)
  const revoked = JSON.parse(frames.at(-1).dynamic.text)
  if (revoked.origin === 'runtime-state-delta') assert.equal(revoked.replace.inventory, null)
  else assert.equal(revoked.runtime.inventory, undefined)
  allowFeature = true
  unregister()
  for await (const event of f.session.submit('Continue the project'))
    assert.notEqual(event.type, 'error')
  const remaining = inventory(frames.at(-1)).workflow.investigate.branches
  assert.ok(remaining.some(({ id }) => id === 'platform/dev'))
  assert.ok(remaining.every(({ id }) => !id.startsWith('product/')))
})

test('workflow hides script operations and command examples when the session only accepts a final answer', async (t) => {
  let frame
  const f = await fixture(t, {
    protocol: { allowed: ['done'] },
    model: driver(async function* (request) {
      frame = request
      yield* done(request)
    }),
  })
  for await (const event of f.session.submit('Answer directly'))
    assert.notEqual(event.type, 'error')
  const tree = inventory(frame)
  assert.equal(tree.totals.capabilities, 0)
  assert.equal(tree.totals.branches, 0)
  assert.doesNotMatch(
    frame.instructions,
    /task\.plan|与用户协作：|Node\.js ESM|scriptWorkspace|modules\.search|async:true/
  )
})

for (const transport of ['text', 'tools']) {
  test(`${transport}: routine actions use stable stage guidance without progress reminders`, async (t) => {
    const frames = []
    const f = await fixture(t, {
      limits: { turns: 16 },
      protocol: { transport },
      model: {
        ...driver(async function* (request) {
          const index = frames.push(request)
          if (index === 1) yield { type: 'text', text: '我先核对数据。\n' }
          if (index === 5) {
            // 被拒绝的预览不进入交付历史。
            yield { type: 'text', text: '这段预览不会被接纳。\n' }
            if (transport === 'tools')
              yield { type: 'tool-call', value: { id: 'bad', name: 'exec', input: { code: 42 } } }
            else yield { type: 'text', text: marker(request) + ' execute({input:variable})\n' }
          } else if (index === 16) {
            yield { type: 'text', text: '核对完成。' }
          } else {
            if (index === 11) yield { type: 'text', text: '已经完成核对，正在复查。\n' }
            if (index === 12) yield { type: 'text', text: '继续复查。\n' }
            // 保留模型主动报告的重要变化。
            if (index === 13) yield { type: 'text', text: '发现数据不一致。\n' }
            for (let i = 0; i < (index === 2 ? 2 : 1); i++) {
              const code = '// 操作标题\nconsole.log(' + (10 * index + i) + ')'
              if (transport === 'tools')
                yield {
                  type: 'tool-call',
                  value: { id: 'exec-' + index + '-' + i, name: 'exec', input: { code } },
                }
              else
                yield {
                  type: 'text',
                  text: turn(request, { execute: { source: code } }).text + '\n',
                }
            }
          }
          yield { type: 'finish', reason: 'stop' }
        }),
        nativeTools: transport === 'tools',
      },
    })
    const accepted = []
    const errors = []
    for await (const event of f.session.submit('核对所有数据')) {
      if (event.type === 'error') errors.push(event.message)
      if (event.type === 'accepted') accepted.push(event.text.trim())
    }
    assert.equal(errors.length, 1)
    assert.match(errors[0], /协议未通过/)
    assert.equal(frames.length, 16)
    assert.match(frames[0].instructions, /按阶段汇报/)
    for (const frame of frames) {
      assert.equal(frame.instructions, frames[0].instructions)
      assert.doesNotMatch(
        JSON.stringify(modelRequestEncoder.messages(frame)),
        /本轮进度提醒|刚刚已汇报进度/
      )
    }
    assert.deepEqual(accepted.filter(Boolean), [
      '我先核对数据。',
      '已经完成核对，正在复查。',
      '继续复查。',
      '发现数据不一致。',
      '核对完成。',
    ])
  })
}

test('the model maintains a durable plan in both transports, and a new task starts empty', async (t) => {
  for (const transport of ['text', 'tools']) {
    await t.test(transport, async (t) => {
      const pending = [{ title: 'Verify the result', status: 'in_progress' }]
      const completed = [{ title: 'Verify the result', status: 'done' }]
      let requests = 0
      const f = await fixture(t, {
        protocol: { transport },
        model: {
          ...driver(async function* (request) {
            const { task } = JSON.parse(
              request.materials.find((item) => item.origin === 'runtime-view').text
            ).partitions
            const index = requests++
            assert.doesNotMatch(request.instructions, /work\.ready/)
            const live = JSON.parse(request.dynamic.text)
            if (index === 0 || index === 3)
              assert.doesNotMatch(JSON.stringify(live), /platform\/protocol-plan/)
            if (index === 1)
              assert.match(JSON.stringify(live), /platform\/protocol-plan.*work\.ready/)
            if (index === 0 || index === 3) assert.equal(task.plan, undefined)
            else assert.deepEqual(task.plan.steps, index === 1 ? pending : completed)
            if (index < 2) {
              const code = index === 0 ? 'console.log("Verified")' : ''
              const options = { plan: index === 0 ? pending : completed }
              if (transport === 'text') {
                const tag = marker(request)
                yield {
                  type: 'text',
                  text: `${tag} execute(${JSON.stringify(options)})\n${code}\n${tag}`,
                }
              } else {
                yield {
                  type: 'tool-call',
                  value: { id: `exec-${index}`, name: 'exec', input: { code, options } },
                }
              }
            } else if (transport === 'text') {
              yield* done(request, 'Verified.')
              return
            } else {
              yield {
                type: 'tool-call',
                value: { id: `done-${index}`, name: 'done', input: { message: 'Verified.' } },
              }
            }
            yield { type: 'finish', reason: 'stop' }
          }),
          nativeTools: transport === 'tools',
        },
      })
      assert.equal(await f.session.getPlan(), null)
      for await (const event of f.session.submit('Verify the result'))
        assert.notEqual(event.type, 'error', JSON.stringify(event))
      const current = await f.session.getPlan()
      assert.ok(current.taskId)
      assert.deepEqual(current.steps, completed)
      for await (const event of f.session.submit({ text: 'Start a new task', task: 'new' }))
        assert.notEqual(event.type, 'error', JSON.stringify(event))
      assert.equal(await f.session.getPlan(), null)
      assert.equal(requests, 4)
    })
  }
})

test('instruction manifest exports the actual request prefix without mutable aliases', async (t) => {
  const frames = []
  const f = await fixture(t, {
    instructions: 'manifest-host-setting',
    model: driver(async function* (request) {
      frames.push(request)
      yield* done(request)
    }),
  })
  const manifest = f.session.instructionManifest()
  assert.equal(new Set(manifest.blocks.map((block) => block.id)).size, manifest.blocks.length)
  assert(
    manifest.blocks.every(
      (block) =>
        block.audience === 'main' &&
        block.source &&
        block.condition &&
        /^[a-f0-9]{64}$/.test(block.revision)
    )
  )
  assert.equal(
    manifest.text,
    manifest.blocks
      .filter((block) => block.enabled)
      .map((block) => block.text)
      .join('')
  )
  manifest.blocks[0].text = 'tampered'
  for await (const event of f.session.submit('user material remains separate'))
    assert.notEqual(event.type, 'error')
  assert.equal(frames[0].instructions, f.session.instructionManifest().text)
  assert(!frames[0].instructions.includes('tampered'))
  assert(!frames[0].instructions.includes('user material remains separate'))
})

test('trace binds instruction manifests to requests across preparation failure and retries', async (t) => {
  const requests = []
  let invalid = true
  const f = await fixture(t, {
    instructions: 'historical instruction snapshot',
    model: driver(async function* (request) {
      requests.push(request)
      if (invalid) {
        invalid = false
        yield { type: 'text', text: ' ' }
        yield { type: 'finish', reason: 'stop' }
      } else yield* done(request)
    }),
  })
  const append = f.session.context.append.bind(f.session.context)
  let fail = true
  f.session.context.append = async (input, signal) => {
    if (fail && input.title === 'runtime:instruction-manifest') {
      fail = false
      throw new Error('injected preparation failure')
    }
    return append(input, signal)
  }
  for await (const event of f.session.submit('failed preparation')) void event
  assert.equal(requests.length, 0)
  const turns = []
  const events = []
  for await (const event of f.session.submit('retry preparation')) {
    events.push(event)
    if (event.type === 'turn') turns.push(event.turnId)
  }
  assert.equal(events.at(-1).status, 'completed')
  assert(events.some((event) => event.type === 'rejected'))
  assert(turns.length >= 2, 'protocol recovery must issue a real retry')
  // A later unrelated snapshot must never be used for an earlier request.
  const decoy = await append({
    kind: 'audit',
    title: 'runtime:instruction-manifest',
    body: JSON.stringify({ text: 'wrong-current-manifest', blocks: [] }),
  })
  const refs = []
  for (const [index, id] of turns.entries()) {
    const trace = await f.session.trace(id, 100000)
    const manifests = trace.records.filter(
      (record) => record.title === 'runtime:instruction-manifest'
    )
    assert.equal(manifests.length, 1)
    const manifest = manifests[0]
    assert.notEqual(manifest.ref.id, decoy.ref.id)
    assert(trace.request.sources.some((ref) => ref.id === manifest.ref.id))
    assert.equal(JSON.parse(manifest.body).text, requests[index].instructions)
    refs.push(manifest.ref.id)
  }
  assert.equal(new Set(refs).size, 1, 'repair reuses the successful preparation snapshot')
})

test('基础 Node 说明与工作区无关，工具用法位于工作树', () => {
  const text = withoutProjectTools(nodeRuntimeInstructions('zh'))
  assert.doesNotMatch(text, /实际产物和执行回执确认结果/)
  assert.doesNotMatch(text, /临时必失败断言|验证用户及打包入口|收尾核要求、差异、回执/)
  assert.doesNotMatch(text, /execa\(|rgPath/)
  assert.doesNotMatch(text, /新增测试|打包入口|项目要求|源码已改/)
})

// 驱动无供应商推理字段，宿主档位仍改变真实请求中的工作树路径。
const standardSteps = { orient: /验收条件/, investigate: /比较有实质差异/, verify: /失败路径/ }
for (const [executionDepth, expected] of [
  [undefined, standardSteps],
  [
    'low',
    {
      orient: /直接动手/,
      investigate: /略过单独检索/,
      execute: /足以证明结果的执行回执.*缺少关键证据时追加核对/,
    },
  ],
  ['medium', { orient: /直接影响/, investigate: /直接调用方/, verify: /直接影响/ }],
  ['high', standardSteps],
  [
    'xhigh',
    { orient: /验收条件/, investigate: /数据兼容/, execute: /按依赖分批/, verify: /恢复行为/ },
  ],
  [
    'max',
    {
      orient: /关键未知/,
      investigate: /先盘查现状/,
      execute: /先确认能回退/,
      verify: /代价最高/,
      finish: /汇总主线证据和子任务交付/,
    },
  ],
]) {
  test(`Platform 工作树深度 ${executionDepth ?? '默认 high'} 进入真实请求`, async (t) => {
    const frames = []
    const model = driver(async function* (request) {
      frames.push(request)
      yield* done(request)
    })
    const f = await fixture(t, {
      executionDepth,
      model,
      agents:
        executionDepth === 'max'
          ? undefined
          : {
              concurrency: 1,
              maxChildren: 1,
              profiles: { reader: { modules: [], node: true, model } },
            },
    })
    for await (const event of f.session.submit('核实任务')) assert.notEqual(event.type, 'error')
    assert(frames.length > 0)
    const text = frames[0].instructions
    const workflow = f.session
      .instructionManifest()
      .blocks.find((block) => block.id === 'platform.runtime.workflow')
    assert.match(workflow.condition, new RegExp(`executionDepth=${executionDepth ?? 'high'}`))
    assert(workflow.text.length <= InstructionReviewBudgets.workflowChars)
    assert.match(
      workflow.text,
      /新消息或补充.*首次动手前必须.*正文里回一句.*无需逐轮汇报.*按阶段汇报/
    )
    assert.match(text, /高风险或不可逆操作先查影响和授权/)
    assert.match(text, /优先核实影响方案或结论的信息/)
    assert.match(text, /区分假设与已核实证据/)
    assert.match(text, /相关输入未变时复用可信检查/)
    const { workflow: tree, capabilities } = inventory(frames[0])
    for (const [stage, rule] of Object.entries(expected)) {
      const lines = workflow.text.split('\n')
      const line = lines.findIndex((text) => text.startsWith(`${stage}：`))
      assert.ok(line >= 0)
      assert.match(lines[line + 1], rule)
    }
    assert.ok(tree.investigate.capabilities.some(({ member }) => member === 'modules'))
    const start = routes(tree.execute, 'velaros:agents', 'start').find(
      ({ id }) => id === 'platform/delegate-subtask'
    )
    if (executionDepth === 'max') {
      assert(!start)
      assert.doesNotMatch(text, /runtime\.assignment/)
    } else {
      assert.ok(capabilities.some(({ module }) => module === 'velaros:agents'))
      assert.ok(start)
      assert.match(text, /runtime\.assignment.*主动.*用户禁止.*写入冲突/)
    }
    if (executionDepth === 'low') {
      assert.doesNotMatch(text, /维护 task.plan/)
      assert.ok(!tree.orient.branches.some(({ id }) => id === 'platform/organize'))
      assert.ok(!tree.execute.branches.some(({ id }) => id === 'platform/notes'))
      assert.ok(!tree.finish.branches.some(({ id }) => id === 'platform/remember'))
    }
  })
}

test('无效 executionDepth 在运行前拒绝', async () => {
  for (const executionDepth of [null, '', 'deep', 1, {}, []])
    await assert.rejects(createRuntime({ executionDepth }), /executionDepth/)
})

test('Platform prompt language reaches English and Chinese requests and expires repair text', async (t) => {
  for (const promptLanguage of [undefined, 'zh']) {
    const zh = promptLanguage === 'zh'
    const frames = []
    const f = await fixture(t, {
      promptLanguage,
      instructions: '宿主原文 / host source',
      protocol: { allowed: ['observe', 'execute', 'done'] },
      model: driver(async function* (request) {
        frames.push(request)
        if (frames.length === 1) {
          yield { type: 'text', text: `${marker(request)} execute({input: variable})\n` }
          yield { type: 'finish', reason: 'stop' }
        } else if (frames.length === 2) {
          yield turn(request, {
            execute: {
              source:
                "import {output} from 'velaros'; import {blobs} from 'velaros:program'; output(blobs.content)",
              blobs: { content: '实际结果 / actual output' },
            },
          })
          yield { type: 'finish', reason: 'stop' }
        } else yield* done(request)
      }),
    })
    const events = []
    for await (const event of f.session.submit('用户原文 / user source')) events.push(event)
    assert.equal(events.at(-1)?.status, 'completed', JSON.stringify(events))
    assert.equal(frames.length, 3)
    assert.equal(f.session.instructionManifest().language, zh ? 'zh' : 'en')
    const [initial, repaired, next] = frames
    const repairText = zh ? /本帧上次响应未通过校验/ : /The previous response failed validation/
    assert.match(initial.instructions, zh ? /工作目录见当前/ : /for the working directory/)
    assert.match(
      initial.instructions,
      zh
        ? /首次动手前必须先在同一响应的正文里回一句/
        : /must reply in one visible sentence.*before the first action in the same response/
    )
    assert.match(initial.instructions, /宿主原文 \/ host source/)
    assert.match(
      initial.instructions,
      zh ? /可合并执行.*可分轮/ : /Consider batching.*splitting turns/
    )
    assert.doesNotMatch(
      initial.instructions,
      /固定流程不要单独预读|skip separate probes|需要说明时可在调用前写正文|with preceding text when helpful/
    )
    assert.match(
      initial.instructions,
      zh ? /连续任务简报本次结果/ : /For recurring tasks briefly report/
    )
    assert.match(initial.compiledPrompt, zh ? /当前运行状态/ : /Current runtime state/)
    assert.match(
      initial.instructions,
      zh ? /代码块仅供展示/ : /Code blocks in prose are for display only/
    )
    assert.match(initial.protocol, zh ? /当前帧标记/ : /Current frame marker/)
    const { messages, retainablePrefixLength } = modelRequestEncoder.layout(initial)
    const status = zh ? /运行时状态（ContextStatus）/ : /Runtime ContextStatus/
    assert.match(messages.at(-1).content, status)
    assert.doesNotMatch(JSON.stringify(messages.slice(0, retainablePrefixLength)), status)
    const { orient, investigate, execute } = inventory(initial).workflow
    const setup = orient.branches.find(({ id }) => id === 'platform/dev-setup')
    assert.match(setup.guidance, /runtime\.environment\.projects/)
    assert.match(initial.instructions, zh ? /封装.*复用/ : /encapsulate.*reuse/i)
    assert.match(initial.instructions, /scriptWorkspace.*@preload/)
    assert.doesNotMatch(setup.guidance, /scriptWorkspace/)
    assert.doesNotMatch(setup.guidance, /第一轮|first turn/)
    const dev = investigate.branches.find(({ id }) => id === 'platform/dev')
    assert.match(dev.guidance, zh ? /会话脚本/ : /session scripts/)
    assert.match(dev.guidance, /runtime\.inventory\.packages/)
    const run = execute.branches.find(({ id }) => id === 'platform/dev-run')
    if (f.session.executionRunner.interpreters?.includes('bash')) {
      assert.equal(run, undefined)
      assert.doesNotMatch(JSON.stringify(execute.branches), /execa/)
    } else assert.match(run.guidance, /execa/)
    assert.doesNotMatch(
      initial.instructions,
      /Promise\.all|JS 语句和编辑分行|Separate JS statements|String\.raw/
    )
    assert.match(dev.guidance, /globby.*diff/)
    assert.doesNotMatch(
      initial.instructions,
      /execa|globby|\bdiff\b|只有中间结果|Only Node supports|限 Node/
    )
    assert.doesNotMatch(run?.guidance ?? '', /undefined/)
    assert.match(initial.instructions, /runtime\.inventory\.packages/)
    assert.doesNotMatch(
      initial.protocol.split('\n').find((line) => line.includes(marker(initial))),
      /\bblobs\b/
    )
    assert.ok(execute.branches.some(({ id }) => id === 'platform/blobs'))
    assert.match(modelText(next), /实际结果 \/ actual output/)
    assert.match(repaired.protocol, repairText)
    assert.match(
      repaired.protocol,
      zh ? /第 1 行：控制参数只接受字面量/ : /Line 1: Control arguments must be literals/
    )
    assert.doesNotMatch(initial.protocol, repairText)
    assert.doesNotMatch(next.protocol, repairText)
    assert.doesNotMatch(JSON.stringify(next.history), repairText)
    const audits = []
    for (const event of events.filter((item) => item.type === 'turn')) {
      const trace = await f.session.trace(event.turnId, 100000)
      audits.push(JSON.parse(trace.request.body).prompts)
    }
    assert.deepEqual(
      audits.map((audit) => audit.language),
      Array(3).fill(zh ? 'zh' : 'en')
    )
    assert(audits[1].entered.includes('frame.repair.retry'))
    assert(audits[2].exited.includes('frame.repair.retry'))
  }
})

test('Platform prompt language also applies to native tool descriptions and repairs', async (t) => {
  for (const promptLanguage of ['en', 'zh']) {
    const requests = []
    const f = await fixture(t, {
      promptLanguage,
      protocol: { transport: 'tools' },
      model: {
        ...driver(async function* (request) {
          requests.push(request)
          if (requests.length === 1)
            yield {
              type: 'tool-call',
              value: {
                id: 'invalid-options',
                name: 'exec',
                input: { code: 'console.log("not executed")', options: '[' },
              },
            }
          else yield { type: 'text', text: 'No execution needed.' }
          yield { type: 'finish', reason: 'stop' }
        }),
        nativeTools: true,
      },
    })
    const events = []
    for await (const event of f.session.submit('Brief reply')) events.push(event)
    assert.equal(events.at(-1)?.status, 'completed', JSON.stringify(events))
    assert.equal(events.filter((event) => event.type === 'rejected').length, 1)
    assert.equal(requests.length, 2)
    const [request, repaired] = requests
    const zh = promptLanguage === 'zh'
    assert.match(request.protocol, zh ? /本轮执行要求/ : /Current-turn execution requirements/)
    for (const frame of [request, repaired]) {
      assert.match(
        frame.instructions,
        zh ? /校验失败在写入前停止/ : /Stop before writing on invalid input/
      )
      assert.match(frame.instructions, zh ? /按要求回读/ : /Read back changes when required/)
      assert.equal(
        frame.instructions.split(zh ? '独立读取可并行' : 'Independent reads can run in parallel')
          .length,
        2
      )
    }
    const execute = request.response.tools.find((tool) => tool.name === 'exec')
    assert.match(execute.description, zh ? /执行一次程序/ : /Run a program once/)
    assert.match(
      repaired.protocol,
      zh ? /options 必须是 JSON 对象/ : /options must be a JSON object/
    )
  }
})

test('workflow customization extends and replaces the request without widening capabilities', async (t) => {
  for (const mode of ['extend', 'replace']) {
    await t.test(mode, async (t) => {
      const seen = []
      const frames = []
      const loaded = []
      const f = await fixture(t, {
        promptLanguage: 'en',
        executionDepth: 'medium',
        workflow(selection) {
          seen.push(selection)
          return {
            mode,
            stages: { investigate: 'Read the authoritative file first.', verify: null },
            omitBranches: ['desktop/guide'],
            branches: [
              {
                id: 'fixture/guide',
                stage: 'investigate',
                when: 'The authoritative file is available.',
              },
              {
                id: 'fixture/hidden',
                stage: 'execute',
                when: 'Private operation',
                use: { module: 'private:module', operation: 'write' },
              },
            ],
          }
        },
        model: driver(async function* (request) {
          frames.push(request)
          yield* done(request)
        }),
      })
      f.runtime.registerWorkflow('desktop', () => {
        loaded.push(true)
        return [
          { id: 'guide', stage: 'orient', when: 'Remove this route' },
          { id: 'assets', stage: 'orient', when: 'Keep this route in extend mode' },
        ]
      })
      for await (const event of f.session.submit('Summarize the plan.'))
        assert.notEqual(event.type, 'error')
      assert.deepEqual(seen, [{ sessionId: 'main', kind: 'main', depth: 'medium', language: 'en' }])
      const manifest = f.session.instructionManifest()
      const workflow = manifest.blocks.find((block) => block.id === 'platform.runtime.workflow')
      assert.match(workflow.text, /Read the authoritative file first/)
      assert.doesNotMatch(workflow.text, /verify:/)
      assert.equal(workflow.text.includes('orient:'), mode === 'extend')
      const serialized = JSON.stringify(frames[0])
      assert.match(serialized, /fixture\/guide/)
      assert.doesNotMatch(serialized, /fixture\/hidden|desktop\/guide/)
      assert.equal(serialized.includes('desktop/assets'), mode === 'extend')
      assert.equal(loaded.length > 0, mode === 'extend')
    })
  }
})

test('INV-57 按需成员只在帧尾展开授权的动态操作，固定业务分支和缺少发现入口的会话保留合同', () => {
  const module = 'velaros:system'
  const store = {
    module,
    member: 'store',
    stage: 'execute',
    summary: 'Shared state',
    operations: { get: 'read', put: 'write' },
  }
  const modules = {
    module,
    member: 'modules',
    stage: 'investigate',
    summary: 'Discover',
    operations: { describe: 'detail', list: 'all', search: 'find' },
  }
  const live = {
    id: 'custom/store',
    stage: 'execute',
    use: { module, member: 'store', operation: 'get' },
    live: true,
    when: 'Look up record',
  }
  const project = (capabilities, branches) =>
    presentInventory(
      boundedInventory(
        {
          capabilities,
          branches,
          packages: [],
          skills: [],
          totals: {
            capabilities: capabilities.length,
            branches: branches.length,
            packages: 0,
            skills: 0,
            ...(branches.some((b) => b.live)
              ? { liveBranches: branches.filter((b) => b.live).length }
              : {}),
          },
        },
        4000
      )
    )
  const domain = {
    module: 'host:domain',
    stage: 'execute',
    summary: 'Editing',
    operations: { read: 'Read '.repeat(32), write: 'Edit '.repeat(32), check: 'Check '.repeat(25) },
  }
  const route = { ...live, use: { module: domain.module, operation: 'write' } }
  const operationsOf = (tree) =>
    tree.workflow.execute.capabilities.find((c) => c.module === domain.module).operations
  const compact = project([modules, domain], [])
  assert.equal(operationsOf(compact).read.summary, undefined)
  assert.deepEqual(inventoryForFrame(project([modules, domain], [route]), false), compact)
  assert.equal(
    operationsOf(project([modules, domain], [{ ...route, live: undefined }])).write.summary,
    domain.operations.write
  )
  assert.equal(operationsOf(project([domain], [])).read.summary, domain.operations.read)
  assert.equal(
    operationsOf(
      project([{ ...modules, operations: { list: 'list', describe: 'describe' } }, domain], [])
    ).read.summary,
    domain.operations.read
  )
  const base = project([store, modules], [])
  const mixed = project([store, modules], [live])
  assert.deepEqual(base.onDemand, ['store'])
  assert.deepEqual(inventoryForFrame(mixed, false), base)
  const extra = inventoryForFrame(mixed, true).workflow.execute.capabilities[0]
  assert.deepEqual(Object.keys(extra.operations), ['get'])
  assert.equal(extra.operations.get.routes[0].id, live.id)
  assert.equal(project([store], []).onDemand, undefined)
  assert.deepEqual(project([store, modules], [{ ...live, live: undefined }]).onDemand, ['store'])
  assert.doesNotMatch(JSON.stringify(project([modules], [live])), /custom\/store/)
})
