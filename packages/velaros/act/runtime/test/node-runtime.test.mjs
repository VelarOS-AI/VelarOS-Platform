import assert from 'node:assert/strict'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'

import { DefaultContextViewLimits } from '@velaros-ai/context'
import { localContextStorage } from '@velaros-ai/context/node'
import { createExclusiveSqliteLock } from '@velaros-ai/core/utils/ExclusiveSqliteLock'
import { modelRequestEncoder } from '@velaros-ai/kernel'
import { createAiSdkModelDriver, createModelRuntimeComposition } from '@velaros-ai/model'
import {
  CodeSurfaceLimits,
  createNodeCodeRunner,
  NodeDefaultPackages,
  nodeRuntimePackages,
  nodeSubprocessCodeRunner,
} from '@velaros-ai/script'

import { ObservationLimits } from '../../../dist/act/runtime/contract/constants.js'
import { ScriptTurnDecoder } from '../../../dist/act/runtime/impl/ScriptTurnDecoder.js'
import { NativeTurnDecoder } from '../../../dist/act/runtime/impl/NativeTurnDecoder.js'
import { ProgramContext } from '../../../dist/act/runtime/impl/ProgramContext.js'
import { runtimeBootstrap } from '../../../dist/act/runtime/impl/RuntimeBootstrap.js'
import {
  createNodeExecutionEnvironment,
  createNodeRuntime,
  resolveNodeRuntimeBinding,
} from '../../../dist/act/runtime/node.js'
import { memoryFrameTail, memoryPrompt } from '../../../dist/act/runtime/utils/context-memory.js'
import { platformWorkflow } from '../../../dist/act/runtime/utils/inventory.js'
import { createEnvironmentRegistry } from '../../../dist/act/system/index.js'
import { createLocalShellHost } from '../../../dist/execution/local.js'
import { skillCapabilityModules } from '../../../dist/skills/index.js'
import {
  builtinSkillDirectories,
  BuiltinSkillNames,
  createSkillRegistry,
  createSkillSession,
  skillComposition,
} from '../../../dist/skills/index.js'

import { historyEntries } from './support/model-turn.mjs'
import { withProjectFixture } from './support/project-fixture.mjs'
import {
  createTestRuntime as createRuntime,
  createTestStorage,
} from './support/runtime-fixture.mjs'
import { withSkillFixture } from './support/skill-fixture.mjs'

const fixtureRoots = new Set()
const platformHasDefaultConfinement = process.platform === 'darwin' || process.platform === 'linux'
// 各测试的 Runtime.close 必须先完成；Windows 不能删除仍由 SQLite 持有的目录。
after(async () => {
  for (const root of fixtureRoots) await rm(root, { recursive: true, force: true })
})

test('宿主可仅提供 npm，未声明的默认包不进入环境，已声明的包仍需完整安装', async () => {
  const root = await mkdtemp(join(tmpdir(), 'velaros-minimal-node-'))
  fixtureRoots.add(root)
  const manifest = join(root, 'package.json')
  await writeFile(manifest, JSON.stringify({ dependencies: { npm: '11' } }))
  assert.deepEqual(nodeRuntimePackages.defaults(root), [])
  await writeFile(manifest, JSON.stringify({ dependencies: { execa: '9' } }))
  assert.throws(() => nodeRuntimePackages.defaults(root), /execa/u)
  await mkdir(join(root, 'node_modules/execa'), { recursive: true })
  await writeFile(
    join(root, 'node_modules/execa/package.json'),
    JSON.stringify({ name: 'execa', version: '9.0.0' })
  )
  assert.deepEqual(nodeRuntimePackages.defaults(root), [
    { name: 'execa', version: '9.0.0', directory: root },
  ])
})

async function fixture(t, extra = {}, mode = 'danger-full-access') {
  const root = await mkdtemp(join(tmpdir(), 'velaros-native-'))
  fixtureRoots.add(root)
  const cwd = join(root, 'workspace')
  await mkdir(cwd)
  const shell = createLocalShellHost({ cwd, processConfinement: { mode, workspaceRoot: cwd } })
  const { selectedSkills, ...nodeExtra } = extra
  let lease
  let registry
  if (selectedSkills) {
    const store = join(root, 'skills')
    await mkdir(store)
    registry = createSkillRegistry({
      directory: store,
      nodeVersion: process.versions.node,
      builtins: builtinSkillDirectories(),
      packages: nodeRuntimePackages.defaults(),
      lock: createExclusiveSqliteLock(() => new DatabaseSync(join(store, 'lock.sqlite'))),
      installer: {
        install: async () => {
          throw Error('unexpected install')
        },
      },
    })
    lease = await registry.acquire(
      skillComposition.select(await registry.list(), [], selectedSkills)
    )
  }
  const node = createNodeExecutionEnvironment({
    cwd,
    directory: join(root, 'runs'),
    host: shell,
    ...nodeExtra,
    ...(lease ? { runtime: lease.environment } : {}),
  })
  t.after(async () => {
    await shell.dispose()
    await lease?.release()
  })
  return { root, cwd, shell, node, registry, lease }
}

const request = (source, timeoutMs = 10_000, operations = {}) => ({
  source,
  timeoutMs,
  operations,
  modules: {},
  blobs: {},
  input: undefined,
})
const commandProgram = (command) =>
  `import {execaCommand} from 'execa'; await execaCommand(${JSON.stringify(command)}, {shell:true,stdout:'inherit',stderr:'inherit'});`
const nativeDone = (message) => ({
  type: 'tool-call',
  value: { id: 'done', name: 'done', input: { message } },
})
const noCalls = async () => {
  throw Error('unexpected host call')
}

test('a trusted logical Node identity preserves the session across executable relocations', async (t) => {
  const f = await fixture(t)
  const relocated = join(f.root, process.platform === 'win32' ? 'relocated.exe' : 'relocated-node')
  await copyFile(process.execPath, relocated)
  const common = {
    cwd: f.cwd,
    binding: { executionIdentity: 'test-host', authorizationScope: 'test-scope' },
    stateDirectory: join(f.root, 'state'),
    host: f.shell,
  }
  assert.notEqual(
    (await resolveNodeRuntimeBinding({ ...common, executable: process.execPath }))
      .executionIdentity,
    (await resolveNodeRuntimeBinding({ ...common, executable: relocated })).executionIdentity
  )
  const open = (executable, executableIdentity = 'trusted-test-node') =>
    createNodeRuntime({ ...common, executableIdentity, execution: { executable } })
  for (const executable of [process.execPath, relocated]) {
    const runtime = await open(executable)
    try {
      const session = await runtime.openSession('relocation')
      await session.context.append({ kind: 'user', body: '核对当前脚本运行路径' })
      const result = await session.execute({ source: 'export default process.execPath' })
      assert.equal(result.result.failed, undefined, JSON.stringify(result))
      assert.equal(await realpath(result.rawValue), await realpath(executable))
    } finally {
      await runtime.close()
    }
  }
  const changed = await open(relocated, 'different-test-node')
  try {
    await assert.rejects(changed.openSession('relocation'), { code: 'CONFLICT' })
  } finally {
    await changed.close()
  }
  await assert.rejects(open(join(f.root, 'missing-node')), { code: 'ENOENT' })
})

test('mixed native repair checks the archived edit before dispatching any writes', async (t) => {
  const f = await fixture(t)
  const log = join(f.cwd, 'mixed.txt')
  const original = "import {appendFileSync} from 'node:fs';appendFileSync('mixed.txt','once'))"
  const fixed = original.slice(0, -1)
  const edits = [{ oldText: "'once'))", newText: "'once')" }]
  let round = 0
  let sourceRef
  let runtime
  runtime = await createRuntime({
    node: f.node,
    storage: localContextStorage({ path: join(f.root, 'mixed.sqlite') }),
    context: { maintenance: false },
    model: {
      id: 'mixed-repair',
      nativeTools: true,
      limits: { contextTokens: 32768, inputTokens: 26000, outputTokens: 1500 },
      estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'test' }),
      async *stream() {
        round++
        const exec = (code, options = {}) => ({
          type: 'tool-call',
          value: { id: `call-${round}`, name: 'exec', input: { code, options } },
        })
        if (round === 1) yield exec(original)
        else if (round === 2) {
          const trace = await runtime.trace('mixed')
          sourceRef = trace.turns[0].executions[0].preflight.draftRef
          assert.ok(sourceRef)
          yield exec(fixed.replace('once', 'wrong'), { sourceRef, edits })
          yield {
            type: 'tool-call',
            value: {
              id: 'sibling',
              name: 'exec',
              input: {
                code: "import {appendFileSync} from 'node:fs';appendFileSync('mixed.txt','sibling')",
              },
            },
          }
        } else if (round === 3) {
          await assert.rejects(readFile(log), { code: 'ENOENT' })
          yield exec(fixed, { sourceRef: 'missing-proof', edits })
        } else if (round === 4) {
          await assert.rejects(readFile(log), { code: 'ENOENT' })
          yield exec(fixed + '\n', { sourceRef, edits })
        } else yield nativeDone('已根据草稿准确执行一次。')
        yield { type: 'finish', reason: 'stop' }
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('mixed')
  const events = []
  for await (const event of session.submit('修复草稿再执行。')) events.push(event)
  assert.equal(events.at(-1).status, 'completed', JSON.stringify(events).slice(-2000))
  assert.equal(await readFile(log, 'utf8'), 'once')
  const trace = await runtime.trace('mixed', { fullContent: true })
  assert.ok(
    trace.turns
      .flatMap((turn) => turn.records)
      .some((record) => record.body?.includes('附带的完整代码与引用解析后的源码不同'))
  )
})

for (const mode of ['handoff', 'finish', 'batch'])
  test('execution-local ' + mode, async (t) => {
    const f = await fixture(t)
    const requests = []
    const code = `import {observe,handoff} from 'velaros';
    import {writeFileSync} from 'node:fs';
    import {writeFile} from 'node:fs/promises';
    import assert from 'node:assert/strict';
    const local={n:0};observe(()=>({n:local.n}));
    for(let i=1;i<=100;i++)local.n=i;
    ${
      mode === 'finish'
        ? ''
        : `if(local.n===100){
      const mark=()=>writeFileSync('finished','unsafe');
      process.on('SIGTERM',mark);process.on('exit',mark);
      setTimeout(mark,0);
      try {
        ${mode === 'batch' ? '' : 'await '}handoff({question:local.n+1});
        mark();
      } catch { mark() } finally { mark() }
    }`
    }
    await writeFile('finished','yes')`
    const runtime = await createRuntime({
      node: f.node,
      storage: localContextStorage({ path: join(f.root, 'decisions.sqlite') }),
      context: { maintenance: false },
      model: {
        id: 'local-decision',
        nativeTools: true,
        limits: { contextTokens: 100000, inputTokens: 90000, outputTokens: 4000 },
        estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'test' }),
        async *stream(req) {
          requests.push(req)
          if (requests.length === 1) {
            yield {
              type: 'tool-call',
              value: { id: 'job', name: 'exec', input: { code, options: { async: false } } },
            }
            if (mode === 'batch')
              yield {
                type: 'tool-call',
                value: {
                  id: 'queued',
                  name: 'exec',
                  input: {
                    code: `import {writeFileSync} from 'node:fs';writeFileSync('finished','queued')`,
                  },
                },
              }
          } else {
            if (requests.length === 2 && mode !== 'finish')
              await assert.rejects(readFile(join(f.cwd, 'finished')), { code: 'ENOENT' })
            assert(requests.length <= 4)
            yield {
              ...nativeDone('ok'),
              value: { ...nativeDone('ok').value, id: 'finish-' + requests.length },
            }
          }
          yield { type: 'finish', reason: 'stop' }
        },
      },
    })
    t.after(() => runtime.close())
    const session = await runtime.openSession('local')
    const events = []
    for await (const event of session.submit('inspect program')) events.push(event)
    assert.equal(
      events.at(-1).status,
      'completed',
      JSON.stringify(events.filter((e) => e.type === 'error')).slice(-600)
    )
    const frames = requests.map(
      (req) =>
        JSON.parse(req.materials.findLast((x) => x.origin === 'runtime-view').text).partitions
          .runtime
    )
    const items = frames.flatMap((frame) => frame.decisions ?? [])
    assert.equal(items.length, 1, JSON.stringify(frames.map((f) => f.jobs)).slice(-530))
    assert.equal(items[0].handoff, mode !== 'finish')
    assert.deepEqual(items[0].state, { n: 100 })
    if (mode !== 'finish') assert.deepEqual(items[0].data, { question: 101 })
    if (mode === 'finish') assert.equal(await readFile(join(f.cwd, 'finished'), 'utf8'), 'yes')
    else {
      await assert.rejects(readFile(join(f.cwd, 'finished')), { code: 'ENOENT' })
      assert.equal(
        frames
          .find((f) => f.decisions)
          ?.jobs.find((job) => job.executionId === items[0].executionId)?.status,
        'succeeded'
      )
    }
  })

test('execution-local snapshot publishing is silent, task bound and read-only denied', async (t) => {
  const f = await fixture(t)
  const requests = []
  const code = `import {observe,handoff} from 'velaros';
    let value=0;observe(()=>({value}));
    for(value=1;value<=3;value++)await observe.publish();
    await handoff({checkpoint:value});`
  const runtime = await createRuntime({
    node: f.node,
    storage: localContextStorage({ path: join(f.root, 'parallel.sqlite') }),
    context: { maintenance: false },
    model: {
      id: 'local-parallel',
      nativeTools: true,
      limits: { contextTokens: 100000, inputTokens: 90000, outputTokens: 4000 },
      estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'test' }),
      async *stream(req) {
        requests.push(req)
        if (requests.length === 1) {
          for (const id of ['a', 'b'])
            yield {
              type: 'tool-call',
              value: { id, name: 'exec', input: { code, options: { async: true } } },
            }
        } else {
          assert(requests.length < 10)
          yield {
            type: 'tool-call',
            value: { id: 'end-' + requests.length, name: 'done', input: { message: 'ok' } },
          }
        }
        yield { type: 'finish', reason: 'stop' }
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('parallel')
  const events = []
  for await (const event of session.submit('parallel')) events.push(event)
  assert.equal(
    events.at(-1).status,
    'completed',
    JSON.stringify(events.filter((e) => e.type === 'error')).slice(-360)
  )
  const readItems = (req) =>
    JSON.parse(req.materials.findLast((x) => x.origin === 'runtime-view').text).partitions.runtime
      .decisions ?? []
  const items = requests.flatMap(readItems).filter((x) => x.handoff)
  assert.equal(items.length, 2)
  assert.equal(new Set(items.map((x) => x.executionId)).size, 2)
  for (const item of items) {
    assert.deepEqual(item.state, { value: 4 })
    assert.deepEqual(item.data, { checkpoint: 4 })
  }
  for await (const event of session.submit('new request')) events.push(event)
  assert.deepEqual(readItems(requests.at(-1)), [])
  if (f.node.observationSupport().available) {
    const runner = createNodeCodeRunner(f.node)
    let called = false
    const result = await runner.run(
      { ...request("import {handoff} from 'velaros';await handoff('denied')"), mode: 'observe' },
      noCalls,
      () => {},
      undefined,
      () => {
        called = true
      }
    )
    assert.equal(called, false)
    assert.equal(result.ok, false)
  }
})

test('execution-local handoff terminates a managed child before delivery', async (t) => {
  const f = await fixture(t)
  const runner = createNodeCodeRunner(f.node)
  const code = `import {handoff} from 'velaros';
    import {spawn} from 'node:child_process';
    import {once} from 'node:events';
    const child=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});console.log('ready');setTimeout(()=>require('fs').writeFileSync('escaped','yes'),500)"],{stdio:['ignore','pipe','ignore']});
    await once(child.stdout,'data');handoff({pid:child.pid});`
  const items = []
  const result = await runner.run(
    { ...request(code), mode: 'execute' },
    noCalls,
    () => {},
    undefined,
    (event) => items.push(event)
  )
  assert(result.ok, JSON.stringify(result).slice(-650))
  assert.equal(result.process.handoff, true)
  assert.equal(result.process.aborted, false)
  assert.equal(items.length, 1)
  await new Promise((resolve) => setTimeout(resolve, 650))
  await assert.rejects(readFile(join(f.cwd, 'escaped')), { code: 'ENOENT' })
})

for (const mode of ['settled', 'cancelled', 'incomplete', 'expired'])
  test('execution-local handoff bridge ' + mode, async (t) => {
    const f = await fixture(t)
    const controller = new AbortController()
    const steps = []
    let finish
    const call = new Promise((resolve) => {
      finish = resolve
    })
    const runner = createNodeCodeRunner({
      cwd: f.cwd,
      directory: f.root,
      execute: async (req, output, signal) => {
        const { request: post } = await import('node:http')
        const send = (path, input) =>
          new Promise((resolve, reject) => {
            const r = post(
              {
                socketPath: req.environment.VELAROS_HOST_SOCKET,
                path,
                method: 'POST',
                headers: { authorization: 'Bearer ' + req.environment.VELAROS_HOST_TOKEN },
              },
              (res) => {
                res.resume()
                resolve(res.statusCode)
              }
            )
            r.on('error', reject)
            r.end(JSON.stringify(input))
          })
        const invoke = () =>
          send('/', { namespace: 'sample', operation: 'read', input: {} }).catch(() => 0)
        const waiting = invoke()
        await new Promise((resolve) => {
          const check = () => (steps.length ? resolve() : setTimeout(check, 5))
          check()
        })
        const stop = new Promise((resolve) =>
          signal.addEventListener('abort', resolve, { once: true })
        )
        const transfer = send('/decision', { handoff: true, state: { n: 2 } }).catch(() => 0)
        await stop
        assert.equal(await invoke(), 409)
        steps.push('closed')
        if (mode !== 'expired')
          setTimeout(() => {
            if (mode === 'cancelled') controller.abort()
            finish({ value: 2 })
          }, 60)
        t.after(async () => {
          finish({})
          await Promise.all([waiting, transfer])
        })
        return {
          signal: 'SIGKILL',
          exitCode: null,
          stdout: '',
          stderr: '',
          aborted: true,
          cleanupIncomplete: mode === 'incomplete',
        }
      },
    })
    const outcome = await runner.run(
      { ...request('', 3000, { sample: ['read'] }), mode: 'execute' },
      async () => {
        steps.push('issued')
        const value = await call
        steps.push('settled')
        return value
      },
      () => {},
      controller.signal,
      () => steps.push('delivered')
    )
    assert.equal(outcome.ok, mode === 'settled', JSON.stringify(outcome))
    assert.deepEqual(steps.slice(0, 2), ['issued', 'closed'])
    if (mode === 'settled') assert.deepEqual(steps, ['issued', 'closed', 'settled', 'delivered'])
    else assert(!steps.includes('delivered'))
    if (mode === 'expired') assert.deepEqual(outcome.pendingCalls, [1])
  })

test('execution-local invalid handoff fails closed and wake is not exported', async (t) => {
  const f = await fixture(t)
  const runner = createNodeCodeRunner(f.node)
  for (const source of [
    "import {wake} from 'velaros';wake()",
    `import {handoff} from 'velaros'; import {writeFileSync} from 'node:fs';try{handoff('x'.repeat(2100))}finally{writeFileSync('after','unsafe')}`,
  ]) {
    const result = await runner.run(
      { ...request(source), mode: 'execute' },
      noCalls,
      () => {},
      undefined,
      () => assert.fail()
    )
    assert.equal(result.ok, false)
    assert.equal(result.process.handoff, undefined)
    await assert.rejects(readFile(join(f.cwd, 'after')), { code: 'ENOENT' })
  }
})

test('package environment assembly forwards live observation support with its original receiver', async (t) => {
  const f = await fixture(t)
  assert.deepEqual(
    nodeSubprocessCodeRunner.observationSupport(),
    createNodeCodeRunner({
      cwd: f.cwd,
      directory: join(f.root, 'default-query'),
      execute: noCalls,
    }).observationSupport()
  )
  class QueryHost {
    #support = { available: false, reason: 'initial host restriction' }
    queries = 0
    commands = 0
    constructor(base) {
      this.base = base
    }
    setSupport(value) {
      this.#support = value
    }
    observationSupport() {
      this.queries++
      return this.#support
    }
    runCommand(...args) {
      this.commands++
      return this.base.runCommand(...args)
    }
    runObservationCommand(...args) {
      this.commands++
      return this.base.runObservationCommand(...args)
    }
  }
  const host = new QueryHost(f.shell)
  const environment = createNodeExecutionEnvironment({
    cwd: f.cwd,
    directory: join(f.root, 'query-runs'),
    host,
  })
  const registry = createEnvironmentRegistry({
    directory: join(f.root, 'package-environment'),
    npm: environment.npm,
  })
  const node = Object.assign(
    Object.create({
      observationSupport() {
        assert.equal(this, node)
        return environment.observationSupport()
      },
      execute(...args) {
        assert.equal(this, node)
        return environment.execute(...args)
      },
    }),
    { cwd: environment.cwd, directory: environment.directory, npm: environment.npm }
  )
  assert.equal(Object.hasOwn(node, 'observationSupport'), false)
  const storage = localContextStorage({ path: join(f.root, 'query-context.sqlite') })
  const options = {
    node,
    storage,
    packageEnvironment: registry,
    binding: { executionIdentity: 'query-host', authorizationScope: 'query-scope' },
  }
  const prepared = await runtimeBootstrap.prepare(options)
  const runtime = await createRuntime(options)
  const native = await createNodeRuntime({
    cwd: f.cwd,
    stateDirectory: join(f.root, 'native-query-state'),
    host,
    packageEnvironment: registry,
    binding: options.binding,
  })
  t.after(async () => {
    await runtime.close()
    await native.close()
  })
  const session = await runtime.openSession('package-query')
  const nativeSession = await native.openSession('native-package-query')
  const commands = host.commands
  for (const support of [
    { available: false, reason: 'backend refused this policy' },
    { available: true },
    { available: false, reason: 'backend policy changed' },
  ]) {
    host.setSupport(support)
    const queries = host.queries
    assert.equal(prepared.runner.observationSupport(), support)
    assert.equal(session.executionRunner.observationSupport(), support)
    assert.equal(nativeSession.executionRunner.observationSupport(), support)
    assert.equal(host.queries, queries + 3)
  }
  const replacement = { available: false, reason: 'replacement query is live' }
  node.observationSupport = function () {
    assert.equal(this, node)
    return replacement
  }
  assert.equal(prepared.runner.observationSupport(), replacement)
  assert.equal(session.executionRunner.observationSupport(), replacement)
  assert.equal(
    host.commands,
    commands,
    'support queries must not start ordinary or read-only commands'
  )
})

for (const explicit of [false, true])
  test(`INV-74 bounded state windows rebuild without losing real Node results or repeating executions (policy=${explicit ? 'explicit' : 'default'})`, async (t) => {
    const f = await fixture(t)
    const evidence = Array.from(
      { length: 60 },
      (_, i) => `source-${i}: exact original evidence`
    ).join('\n')
    await writeFile(join(f.cwd, 'evidence.txt'), evidence)
    const requests = []
    let turn = 0
    const runtime = await createRuntime({
      node: f.node,

      context: {
        maintenance: false,
        policy: {
          windowTokens: explicit ? 24000 : 8000,
          ...(explicit ? { retainedFrameRatio: 0.125 } : {}),
        },
      },
      storage: localContextStorage({ path: join(f.root, 'bounded-state.sqlite') }),
      model: {
        id: 'bounded-state',
        nativeTools: true,
        limits: { contextTokens: 128000, inputTokens: 120000, outputTokens: 4000 },
        estimate: async (request) => ({
          tokens: Math.ceil(JSON.stringify(modelRequestEncoder.messages(request)).length / 4),
          precision: 'exact',
          basis: 'deterministic input size for runtime integration',
        }),
        async *stream(request) {
          requests.push(request)
          if (++turn <= 9)
            yield {
              type: 'tool-call',
              value: {
                id: `step-${turn}`,
                name: 'exec',
                input: {
                  code: `import {readFile,appendFile} from 'node:fs/promises'; await appendFile('calls.txt', '${turn},'); console.log(${turn === 1 ? "await readFile('evidence.txt','utf8')" : JSON.stringify(`step ${turn} complete`)});`,
                },
              },
            }
          else yield nativeDone('Evidence preserved; all steps executed once.')
          yield { type: 'finish', reason: 'stop' }
        },
      },
    })
    t.after(() => runtime.close())
    const session = await runtime.openSession('bounded-state')
    const events = []
    for await (const event of session.submit(
      'Read the exact evidence, complete the steps and preserve the original output.'
    )) {
      assert.notEqual(event.type, 'error')
      events.push(event)
    }
    assert.equal(events.at(-1).status, 'completed')
    assert.equal(requests.length, 10)
    assert.equal(await readFile(join(f.cwd, 'calls.txt'), 'utf8'), '1,2,3,4,5,6,7,8,9,')
    const firstResult = historyEntries(requests[1]).find(
      (item) => item.origin === 'runtime-execution'
    )
    assert(firstResult?.ref)
    let retained = 0
    let rebuilt = 0
    const content = (request) => {
      const { messages, retainablePrefixLength } = modelRequestEncoder.layout(request)
      return messages
        .slice(0, retainablePrefixLength)
        .map(({ role, content }) => ({ role, content }))
    }
    for (const [index, request] of requests.entries()) {
      const states = request.history.filter(
        (m) =>
          typeof m.content === 'string' && m.content.startsWith('当前运行状态（origin=runtime-view')
      )
      if (index && !states.length) rebuilt++
      if (states.length) {
        retained++
        const previous = content(requests[index - 1])
        assert.deepEqual(content(request).slice(0, previous.length), previous)
      }
      const frame = JSON.parse(request.materials.find((m) => m.origin === 'runtime-view').text)
      assert.equal(frame.partitions.runtime.decision.missing?.length ?? 0, 0)
      if (index) {
        const sealed = frame.partitions.recent.historyState.from >= firstResult.sequence
        const delivered = [
          request.compiledPrompt,
          ...request.history.map((m) =>
            typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
          ),
        ].join('\n')
        if (!sealed)
          assert(
            delivered.includes(evidence.replaceAll('\n', '\\n')) || delivered.includes(evidence),
            `source body at request ${index + 1}`
          )
        assert.equal(
          request.history.filter((m) => m.toolExchange?.calls.some((c) => c.id === 'step-1'))
            .length,
          sealed ? 0 : 1
        )
      }
    }
    assert(retained > 0, 'Accepted wire prefixes remain inside each state window')
    assert(rebuilt > 0, 'Independent state budget rebuilds before total capacity is exhausted')
    const recalled = await session.execute({
      source: `import {materials} from 'velaros:system';export default await materials.read({ref:${JSON.stringify(firstResult.ref)}});`,
    })
    assert(recalled.checked && !recalled.result.failed, JSON.stringify(recalled))
    assert(recalled.rawValue.text.includes(evidence.replaceAll('\n', '\\n')))
  })

for (const mode of ['permissions', 'lease', 'handoff'])
  test('gateway append: ' + mode, {
    skip: mode !== 'permissions' && !platformHasDefaultConfinement,
  }, async (t) => {
    const observe = mode !== 'permissions'
    const count = mode === 'handoff' ? 3 : observe ? ObservationLimits.leaseTurns + 2 : 4
    const f = await fixture(t)
    const bodies = []
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const index = bodies.push(JSON.parse(init.body))
      assert(index <= count)
      const last = index === count
      const call = {
        index: 0,
        id: `call_${index}`,
        type: 'function',
        function: {
          name: last ? 'done' : mode === 'lease' && index === 1 ? 'observe' : 'exec',
          arguments: JSON.stringify(
            observe && index === 1
              ? {
                  code:
                    mode === 'handoff'
                      ? `import {observe,handoff} from 'velaros';let x=7;observe(()=>({x}));await handoff({n:x+1})`
                      : "import {output} from 'velaros'; output('LEASE_'+'PAYLOAD')",
                }
              : last
                ? { message: 'Done.' }
                : { code: `console.log('gateway-result-${index}')` }
          ),
        },
      }
      const chunk = {
        id: `resp_${index}`,
        object: 'chat.completion.chunk',
        created: index,
        model: 'fixture',
      }
      const chunks = [
        {
          ...chunk,
          choices: [
            { index: 0, delta: { role: 'assistant', tool_calls: [call] }, finish_reason: null },
          ],
        },
        {
          ...chunk,
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: {
            prompt_tokens: 5000,
            completion_tokens: 20,
            total_tokens: 5020,
            prompt_tokens_details: { cached_tokens: index === 1 ? 0 : 4000 },
          },
        },
      ]
      return new Response(
        chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } }
      )
    })
    const composition = createModelRuntimeComposition({
      environment: {},
      providerScripts: { configPaths: [] },
    })
    const provider = composition.agentModelRuntime.createAgentProvider({
      provider: 'openai-compatible-gateway',
      apiKey: 'offline',
      baseURL: 'https://offline.invalid/v1',
    })
    const model = createAiSdkModelDriver({
      id: 'openai-compatible-gateway/fixture',
      model: provider('fixture'),
      limits: { contextTokens: 128000, inputTokens: 120000, outputTokens: 4000 },
    })
    const runtime = await createRuntime({
      node: f.node,
      model,
      context: { maintenance: false },
      storage: localContextStorage({ path: join(f.root, 'gateway.sqlite') }),
    })
    t.after(() => runtime.close())
    if (!observe)
      runtime.registerWorkflow('gateway-access', () =>
        bodies.length === 1 ? [{ id: 'permission', stage: 'verify', when: 'ONLY_THIS_FRAME' }] : []
      )
    const session = await runtime.openSession('gateway')
    const events = []
    for await (const event of session.submit('Print three results and finish.')) events.push(event)
    assert.equal(events.filter((e) => e.type === 'usage').at(-1)?.cacheReadTokens, 4000)
    assert.equal(events.at(-1).status, 'completed')
    assert.equal(bodies.length, count)
    for (const [i, body] of bodies.entries()) {
      if (!i) continue
      if (observe) {
        const current = body.messages.findLast(
          (m) => m.role === 'user' && String(m.content).startsWith('{"origin":"runtime-')
        )
        const parsed = JSON.parse(current.content)
        const observation = parsed.current ?? parsed.replace?.current
        if (i === count - 1) {
          assert(!JSON.stringify(body.messages).includes('LEASE_PAYLOAD'))
          assert(!observation?.sourceRef)
          continue
        }
        if (mode === 'handoff') {
          const decision = (parsed.runtime?.decisions ?? parsed.replace?.decisions)?.[0]
          assert.equal(decision?.handoff, true, JSON.stringify(parsed).slice(-600))
          assert.deepEqual(decision.state, { x: 7 })
          assert.deepEqual(decision.data, { n: 8 })
          continue
        }
        assert.equal(observation?.lease?.remainingTurns, count - i - 1)
        if (i === 1) {
          assert(JSON.stringify(body.messages).includes('LEASE_PAYLOAD'))
          continue
        }
        if (i === 2) continue
      }
      const previous = bodies[i - 1]
      assert.deepEqual(body.tools, previous.tools)
      assert(
        JSON.stringify(body.messages.slice(0, previous.messages.length)) ===
          JSON.stringify(previous.messages)
      )
      const addition = body.messages.slice(previous.messages.length)
      assert(addition.some((m) => m.role === 'tool' && m.tool_call_id === `call_${i}`))
      const delta = addition.find((m) =>
        String(m.content).startsWith('{"origin":"runtime-state-delta"')
      )
      assert(delta)
      const state = JSON.parse(delta.content)
      if (!observe) {
        if (i === 1) assert(JSON.stringify(state.replace.inventory).includes('ONLY_THIS_FRAME'))
        if (i === 2) assert.equal(state.replace.inventory, null)
        if (i === 3)
          assert(
            delta.content.length <
              previous.messages.find((m) =>
                String(m.content).startsWith('{"origin":"runtime-state"')
              ).content.length
          )
      }
    }
  })

for (const reopen of ['unchanged', 'permission-change', 'damaged-checkpoint'])
  test(`Responses appends across host reopen: ${reopen}`, async (t) => {
    const owned = { runtime: null }
    // 先关闭 SQLite 所有者，再由 fixture 删除目录；Windows 不允许删除打开的数据库。
    t.after(() => owned.runtime?.close())
    const f = await fixture(t)
    const bodies = []
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const index = bodies.push(JSON.parse(init.body))
      assert(index <= 4)
      const item = {
        type: 'function_call',
        id: `fc_node_${index}`,
        call_id: `call_node_${index}`,
        name: index % 2 === 1 ? 'exec' : 'done',
        arguments: JSON.stringify(
          index % 2 === 1 ? { code: "console.log('observed-native-output')" } : { message: 'Done.' }
        ),
        status: 'completed',
      }
      const chunks = [
        {
          type: 'response.created',
          response: { id: `resp_${index}`, created_at: index, model: 'gpt-5.6-sol' },
        },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
        { type: 'response.function_call_arguments.delta', item_id: item.id, delta: item.arguments },
        { type: 'response.output_item.done', output_index: 0, item },
        {
          type: 'response.completed',
          response: {
            usage: {
              input_tokens: 1000,
              output_tokens: 20,
              input_tokens_details: { cached_tokens: index === 1 ? 0 : 500 },
            },
          },
        },
      ]
      return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      })
    })
    const composition = createModelRuntimeComposition({
      environment: {},
      providerScripts: { configPaths: [] },
    })
    const provider = composition.agentModelRuntime.createAgentProvider({
      provider: 'openai-responses',
      apiKey: 'offline',
      baseURL: 'https://offline.invalid/v1',
    })
    const model = createAiSdkModelDriver({
      id: 'openai-responses:desktop-profile/gpt-5.6-sol',
      model: provider('gpt-5.6-sol'),
      limits: { contextTokens: 128000, inputTokens: 120000, outputTokens: 4000 },
    })
    let revision = 0
    async function openHostSession(workspace) {
      const runtime = await createRuntime({
        node: f.node,
        model,
        context: { maintenance: false },
        storage: localContextStorage({ path: join(f.root, 'prompt-cache.sqlite') }),
        onMetric() {},
        environment: () => ({ workspace, changingState: `revision-${++revision}` }),
      })
      owned.runtime = runtime
      runtime.registerWorkflow('wire-test', () =>
        bodies.length < 2
          ? [{ id: 'review', stage: 'verify', when: `Review resource-${revision}` }]
          : []
      )
      return runtime.openSession('prompt-cache')
    }
    let session = await openHostSession('project')
    const events = []
    for await (const event of session.submit('Print the requested result and finish.'))
      events.push(event)
    await owned.runtime.close()
    if (reopen === 'damaged-checkpoint') {
      const db = new DatabaseSync(join(f.root, 'prompt-cache.sqlite'))
      try {
        assert.equal(db.prepare("UPDATE request_prefixes SET body='truncated'").run().changes, 1)
      } finally {
        db.close()
      }
    }
    session = await openHostSession(reopen === 'permission-change' ? 'readonly' : 'project')
    for await (const event of session.submit('Print the result once more and finish.'))
      events.push(event)
    assert.equal(events.at(-1).status, 'completed')
    assert.equal(bodies.length, 4)
    const [first, second] = bodies
    assert.equal(first.prompt_cache_key, second.prompt_cache_key)
    assert.match(first.prompt_cache_key, /^[a-f0-9]{32}$/u)
    assert.deepEqual(first.tools, second.tools)
    for (const [index, current] of bodies.entries()) {
      assert.equal(current.prompt_cache_key, first.prompt_cache_key)
      assert.deepEqual(current.tools, first.tools)
      const newBaseline = index === 2 && reopen !== 'unchanged'
      if (newBaseline)
        assert.notDeepEqual(current.input.slice(0, bodies[1].input.length), bodies[1].input)
      const previous = newBaseline ? [] : (bodies[index - 1]?.input ?? [])
      assert.deepEqual(
        current.input.slice(0, previous.length),
        previous,
        `input prefix at request ${index + 1}`
      )
      const addition = current.input.slice(previous.length)
      const updates = addition.flatMap((item) =>
        item.role === 'user' && Array.isArray(item.content)
          ? item.content
              .filter(
                (part) =>
                  part.type === 'input_text' && part.text.startsWith('{"origin":"runtime-state')
              )
              .map((part) => JSON.parse(part.text))
          : []
      )
      assert.equal(updates.length, 1, `runtime state in the addition at request ${index + 1}`)
      assert.equal(current.instructions, undefined)
      const [state] = updates
      if (newBaseline) {
        assert.equal(state.origin, 'runtime-state')
        assert.equal(state.runtime.environment.changingState, 'revision-3')
      } else if (index === 0) {
        assert.equal(state.origin, 'runtime-state')
        assert.equal(state.runtime.environment.changingState, 'revision-1')
        assert.match(JSON.stringify(state.runtime.inventory), /resource-1/)
        assert(state.runtime.executionTime)
        assert(state.runtime.environment.localTime)
      } else {
        assert.equal(state.origin, 'runtime-state-delta')
        assert.equal(state.update.environment.changingState, `revision-${index + 1}`)
        if (index === 1) assert.match(JSON.stringify(state.replace.inventory), /resource-2/)
        if (index === 2) assert.equal(state.replace.inventory, null)
        if (index % 2 === 1)
          assert(
            addition.some(
              (item) =>
                item.type === 'function_call_output' && item.call_id === `call_node_${index}`
            )
          )
      }
    }
    const system = JSON.stringify(
      first.input.filter((item) => ['system', 'developer'].includes(item.role))
    )
    assert(system.includes('Node.js ESM'))
    assert(system.includes(`默认 ${CodeSurfaceLimits.timeoutMs}ms`))
    assert(system.includes('options.timeoutMs'))
    assert.match(
      system,
      /同批普通程序默认并行执行.*需要依赖前序结果或严格顺序时设 async:false.*常驻服务用 async:\\"service\\" 立即取句柄/
    )
    assert(system.includes('后台工作仍属于当前任务'))
    assert(system.includes('完成声明不会停止或分离仍在运行的程序'))
    assert(system.includes('execution'))
    assert(!system.includes('revision-'))
    assert(!system.includes('apply_patch'))
    assert(!system.includes('declare module'))
    const result = second.input.find((item) => item.type === 'function_call_output')
    assert(JSON.stringify(result.output).includes('observed-native-output'))
    assert.doesNotMatch(JSON.stringify(result.output), /prompt_cache_breakpoint/)
    assert.doesNotMatch(JSON.stringify(second), /prompt_cache_breakpoint/)
    assert(!JSON.stringify(second).includes('promptCacheBreakpoint'))
    const usage = events.filter((event) => event.type === 'usage').at(-1)
    assert.equal(usage.cacheReadTokens, 500)
    assert.equal(usage.cacheWriteTokens, undefined)
  })

test('provider code-only stream failures retry through the real SDK without repeating native Node effects', async (t) => {
  const f = await fixture(t)
  const bodies = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    const index = bodies.length
    assert(index <= 4)
    const parts = [
      {
        type: 'response.created',
        response: { id: `resp_${index}`, created_at: 1, model: 'fixture' },
      },
    ]
    if (index < 4) {
      const text = index === 1 ? 'a' : index === 2 ? 'unaccepted' : 'b'
      const input = JSON.stringify({
        code: `import {appendFile} from 'node:fs/promises'; await appendFile('effects.txt',${JSON.stringify(text)});`,
      })
      const item = {
        type: 'function_call',
        id: `fc_${index}`,
        call_id: `call_${index}`,
        name: 'exec',
      }
      parts.push(
        { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
        {
          type: 'response.function_call_arguments.delta',
          item_id: item.id,
          output_index: 0,
          delta: input,
        },
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: { ...item, arguments: input, status: 'completed' },
        }
      )
    } else {
      const item = { type: 'function_call', id: 'fc_done', call_id: 'call_done', name: 'done' }
      const input = JSON.stringify({ message: 'Both requested writes are complete.' })
      parts.push(
        { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
        { type: 'response.function_call_arguments.delta', item_id: item.id, delta: input },
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: { ...item, arguments: input, status: 'completed' },
        }
      )
    }
    parts.push(
      index === 2
        ? {
            type: 'response.failed',
            sequence_number: 4,
            response: { error: { code: 'upstream_error', message: 'stream_read_error' } },
          }
        : {
            type: 'response.completed',
            response: { usage: { input_tokens: 100, output_tokens: 20 } },
          }
    )
    return new Response(parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  const composition = createModelRuntimeComposition({
    environment: {},
    providerScripts: { configPaths: [] },
  })
  const provider = composition.agentModelRuntime.createAgentProvider({
    provider: 'openai',
    apiKey: 'offline',
    baseURL: 'https://offline.invalid/v1',
  })
  const model = createAiSdkModelDriver({
    id: 'openai/fixture',
    model: provider('fixture'),
    limits: { contextTokens: 128000, inputTokens: 120000, outputTokens: 4000 },
  })
  const runtime = await createRuntime({
    node: f.node,

    context: { maintenance: false },
    storage: localContextStorage({ path: join(f.root, 'provider-retry.sqlite') }),
    model,
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('provider-retry')
  const events = []
  for await (const event of session.submit('Append a and then b to effects.txt exactly once.'))
    events.push(event)
  assert.equal(events.at(-1).status, 'completed')
  assert.equal(bodies.length, 4)
  assert.equal(events.filter((event) => event.type === 'rejected').length, 1)
  assert.equal(events.filter((event) => event.type === 'usage').length, 3)
  assert.equal(await readFile(join(f.cwd, 'effects.txt'), 'utf8'), 'ab')
  assert.deepEqual(bodies[2], bodies[1])
  assert(!JSON.stringify(bodies.slice(2)).includes('unaccepted'))
  const trace = await runtime.trace('provider-retry', { fullContent: true })
  assert.equal(trace.turns.length, 4)
  assert.equal(trace.turns[1].executions.length, 0)
  assert.equal(trace.turns.flatMap((turn) => turn.executions).length, 2)
})

for (const reportUsage of [false, true])
  test(`native execution survives suspended model waiting with usage=${reportUsage}`, async (t) => {
    const f = await fixture(t)
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    let calls = 0
    const runtime = await createRuntime({
      node: f.node,

      context: { maintenance: false },
      storage: localContextStorage({ path: join(f.root, 'resume.sqlite') }),
      model: {
        id: 'suspended-native',
        nativeTools: true,
        limits: { contextTokens: 128000, inputTokens: 120000, outputTokens: 4000 },
        estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
        async *stream() {
          calls++
          t.mock.timers.tick(DefaultContextViewLimits.leaseMs + 650_000)
          if (reportUsage) yield { type: 'usage', inputTokens: 100, outputTokens: 20 }
          if (calls === 1)
            yield {
              type: 'tool-call',
              value: {
                id: 'append-once',
                name: 'exec',
                input: {
                  code: "import {appendFile} from 'node:fs/promises'; await appendFile('effects.txt','x'); console.log('written')",
                },
              },
            }
          else yield nativeDone('The one requested write completed.')
          yield { type: 'finish', reason: 'stop' }
        },
      },
    })
    t.after(() => runtime.close())
    const session = await runtime.openSession('resume')
    const events = []
    for await (const event of session.submit('Append x exactly once to effects.txt.'))
      events.push(event)
    assert.deepEqual(
      events.filter((event) => event.type === 'error'),
      []
    )
    assert(events.some((event) => event.type === 'state' && event.status === 'completed'))
    assert.equal(calls, 2)
    assert.equal(await readFile(join(f.cwd, 'effects.txt'), 'utf8'), 'x')
  })

test('native Node calls preserve a restricted runner and expose only the allowed entry', async (t) => {
  const f = await fixture(t)
  await writeFile(join(f.cwd, 'input.txt'), 'read-only-source')
  const modes = []
  const runner = createNodeCodeRunner({
    ...f.node,
    execute: (request, output, signal) => {
      modes.push('observe')
      return f.node.execute({ ...request, mode: 'observe' }, output, signal)
    },
  })
  let turn = 0
  const runtime = await createRuntime({
    runner,
    protocol: { allowed: ['blobs', 'execute', 'done'], defaultRetain: 'task' },

    context: { maintenance: false },
    storage: localContextStorage({ path: join(f.root, 'restricted.sqlite') }),
    model: {
      id: 'restricted-native',
      nativeTools: true,
      limits: { contextTokens: 128000, inputTokens: 120000, outputTokens: 4000 },
      estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
      async *stream(request) {
        assert.equal(request.response.type, 'tools')
        assert.match(request.compiledPrompt, /当前运行状态/)
        assert.doesNotMatch(request.compiledPrompt, /Runtime 本帧工作内存/)
        assert.doesNotMatch(request.instructions, /snapshotPlans/)
        assert.deepEqual(
          request.response.tools.map((tool) => tool.name),
          ['blobs', 'exec', 'done']
        )
        if (++turn === 1)
          yield {
            type: 'tool-call',
            value: {
              id: 'read',
              name: 'exec',
              input: {
                code: "import {readFile} from 'node:fs/promises'; console.log(await readFile('input.txt','utf8'))",
              },
            },
          }
        else if (turn === 2) {
          assert(request.history.some((message) => message.toolExchange?.calls[0]?.id === 'read'))
          yield {
            type: 'tool-call',
            value: {
              id: 'write',
              name: 'exec',
              input: {
                code: "import {writeFile} from 'node:fs/promises'; await writeFile('input.txt','changed')",
              },
            },
          }
        } else
          yield nativeDone(
            platformHasDefaultConfinement
              ? '已读取来源，写入受到宿主的只读限制。'
              : '宿主无法隔离只读进程，已拒绝读取和写入。'
          )
        yield { type: 'finish', reason: 'stop' }
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('restricted')
  for await (const event of session.submit('验证只读来源和写入限制'))
    assert.notEqual(event.type, 'error')
  assert.deepEqual(modes, ['observe', 'observe'])
  assert.equal(await readFile(join(f.cwd, 'input.txt'), 'utf8'), 'read-only-source')
  const trace = await runtime.trace('restricted', { fullContent: true })
  assert.equal(
    trace.turns[0].executions[0].status,
    platformHasDefaultConfinement ? 'succeeded' : 'failed'
  )
  assert.equal(trace.turns[1].executions[0].status, 'failed')
  if (!platformHasDefaultConfinement)
    for (const turn of trace.turns.slice(0, 2))
      assert.equal(turn.executions[0].failure.code, 'SHELL_CONFINEMENT_UNAVAILABLE')
})

test('text and native execute previews identify Bash before a trace is available', () => {
  const options = { interpreters: ['bash'] }
  const text = new ScriptTurnDecoder('@@sfixed', options)
  const native = new NativeTurnDecoder(options)
  const previews = [
    text.push('@@sfixed execute({"language":"bash"})\n# sample\n@@sfixed\n'),
    native.acceptTool({
      id: 'one',
      name: 'exec',
      input: { code: '# sample', options: { language: 'bash' } },
    }),
  ]
  for (const events of previews) {
    assert.equal(events[0].phase, 'start')
    assert.equal(events[0].language, 'bash')
  }
})

test('native decoder rejects ungranted Shell and honors configured response budgets', () => {
  const decoder = new NativeTurnDecoder({ allowed: ['execute', 'done'], maxBlocks: 1 })
  assert.throws(
    () => decoder.acceptTool({ id: 'shell', name: 'shell', input: { code: 'true' } }),
    /native tool is unavailable/
  )
  decoder.reset()
  decoder.acceptTool({ id: 'one', name: 'exec', input: { code: 'console.log(1)' } })
  assert.throws(
    () => decoder.acceptTool({ id: 'two', name: 'exec', input: { code: 'console.log(2)' } }),
    { code: 'SCRIPT_PROTOCOL', message: /control operation limit/ }
  )
  assert.throws(
    () => new NativeTurnDecoder({ maxChars: 8 }).push('ninechars'),
    /protocol character limit/
  )
})

test('INV-10 native executions honor the common segment, task and finite retention policy', () => {
  for (const duration of [undefined, 'segment', 'task', 1, 2, 32]) {
    const decoder = new NativeTurnDecoder(duration === undefined ? {} : { defaultRetain: duration })
    for (const name of ['shell', 'node'])
      decoder.acceptTool({
        id: name,
        name: 'exec',
        input: { code: name === 'shell' ? 'true' : '1' },
      })
    assert.deepEqual(
      decoder.finish().submission.executions.map((execution) => execution.program.retainTurns),
      [duration ?? 'segment', duration ?? 'segment']
    )
  }
})

test('INV-10 native result leases survive their configured scope without re-execution', async (t) => {
  for (const duration of [undefined, 'task', 4])
    await t.test(String(duration ?? 'segment'), async (t) => {
      const f = await fixture(t)
      const payload = 'original output retained across subsequent editing steps'
      await writeFile(join(f.cwd, 'source.txt'), payload)
      const readSource =
        "import {readFile,appendFile} from 'node:fs/promises'; console.log(await readFile('source.txt','utf8')); await appendFile('calls.txt','x')"
      const childSource = `import {execa} from 'execa'; await execa(process.execPath,['--input-type=module','-e',${JSON.stringify(readSource)}],{stdin:'ignore',stdout:'inherit',stderr:'inherit'});`
      const storage = localContextStorage({ path: join(f.root, 'retention.sqlite') })
      const id = 'retention'
      const requests = []
      let turn = 0
      const runtime = await createRuntime({
        node: f.node,
        protocol: duration === undefined ? {} : { defaultRetain: duration },

        context: { maintenance: false },
        storage,
        model: {
          id: 'native-retention',
          nativeTools: true,
          limits: { contextTokens: 128000, inputTokens: 120000, outputTokens: 4000 },
          estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
          async *stream(request) {
            requests.push(request)
            if (++turn <= 5)
              yield {
                type: 'tool-call',
                value: {
                  id: `step-${turn}`,
                  name: 'exec',
                  input: {
                    code: turn % 2 ? childSource : readSource,
                  },
                },
              }
            else yield nativeDone('已核对全部步骤。')
            yield { type: 'finish', reason: 'stop' }
          },
        },
      })
      t.after(() => runtime.close())
      const session = await runtime.openSession(id)
      for await (const event of session.submit('逐步读取材料并保留原输出。'))
        assert.notEqual(event.type, 'error')
      assert.equal(turn, 6)
      const frames = requests.map((request) =>
        JSON.parse(request.materials.find((item) => item.origin === 'runtime-view').text)
      )
      const firstRef = frames[1].partitions.recent.results[0].ref
      assert.equal(frames[1].partitions.recent.results[0].remainingTurns, duration ?? 'segment')
      for (const frame of frames.slice(1, 5))
        assert(frame.partitions.recent.results.some((result) => result.ref === firstRef))
      const finalResults = frames.at(-1).partitions.recent.results
      assert.equal(
        finalResults.some((result) => result.ref === firstRef),
        duration !== 4
      )
      if (duration !== 4)
        assert.equal(
          finalResults.find((result) => result.ref === firstRef).remainingTurns,
          duration ?? 'segment'
        )
      const wires = requests.map((request) => {
        const { messages, retainablePrefixLength } = modelRequestEncoder.layout(request)
        return messages
          .slice(0, retainablePrefixLength)
          .map(({ role, content, toolExchange, toolResult }) => ({
            role,
            content,
            toolExchange,
            toolResult,
          }))
      })
      const exchange = wires[1].find((message) =>
        message.toolExchange?.calls.some((call) => call.id === 'step-1')
      ).toolExchange
      assert.equal(exchange.results[0].output.resultRef, firstRef)
      const original = wires[1].find((message) => message.toolResult?.callId === 'step-1')
      assert.ok(original)
      assert(original.content.includes(payload))
      for (const wire of wires.slice(2)) assert.deepEqual(wire.slice(0, wires[1].length), wires[1])
      assert.equal(await readFile(join(f.cwd, 'calls.txt'), 'utf8'), 'xxxxx')
      const programs = new ProgramContext(id, session.context, storage)
      const leases = (await programs.state()).leases
      assert(leases.every((lease) => !lease.segment && !lease.task))
      assert.match((await programs.read(firstRef)).text, /original output retained/)
    })
})

test('fresh native output shares unused result capacity and reaches the next request intact', async (t) => {
  const f = await fixture(t)
  const source = Array.from(
    { length: 120 },
    (_, index) => `const value${index} = "source-${index}";`
  ).join('\n')
  await writeFile(join(f.cwd, 'source.txt'), source)
  let turn = 0
  const runtime = await createRuntime({
    node: f.node,

    context: { maintenance: false },
    limits: { projectionChars: 26000 },
    storage: localContextStorage({ path: join(f.root, 'output.sqlite') }),
    model: {
      id: 'native-output-capacity',
      nativeTools: true,
      limits: { contextTokens: 65536, inputTokens: 32768, outputTokens: 12000 },
      estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
      async *stream(request) {
        if (++turn === 1) {
          for (let index = 0; index < 5; index++)
            yield {
              type: 'tool-call',
              value: {
                id: `output-${index}`,
                name: 'exec',
                input: {
                  code: commandProgram(
                    index === 0 ? 'cat source.txt' : `printf 'receipt-${index}'`
                  ),
                },
              },
            }
        } else {
          const messages = request.history.filter((message) => message.role === 'user')
          const outputs = messages.flatMap((message) => {
            const marker = '当次输出：\n'
            const start = message.content.indexOf(marker)
            return start < 0 ? [] : [JSON.parse(message.content.slice(start + marker.length))]
          })
          assert(outputs.some((output) => output.result?.process?.stdout === source))
          for (let index = 1; index < 5; index++)
            assert(outputs.some((output) => output.result?.process?.stdout === `receipt-${index}`))
          yield nativeDone('已读取完整源码与同批回执。')
        }
        yield { type: 'finish', reason: 'stop' }
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('output')
  for await (const event of session.submit('读取文件并核对全部源码。'))
    assert.notEqual(event.type, 'error')
  assert.equal(turn, 2)
})

test('native Execa/Node calls execute after acceptance and recover matched history from storage', async (t) => {
  const f = await fixture(t)
  const requests = []
  let turn = 0
  const model = {
    id: 'native-fixture',
    nativeTools: true,
    limits: { contextTokens: 128000, inputTokens: 120000, outputTokens: 4000 },
    estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
    async *stream(request) {
      requests.push(request)
      assert.equal(request.response.type, 'tools')
      assert.deepEqual(
        request.response.tools.map((tool) => tool.name),
        ['blobs', 'observe', 'exec', 'done']
      )
      turn++
      if (turn === 1)
        yield {
          type: 'tool-call',
          value: {
            id: 'call_shell',
            name: 'exec',
            input: { code: commandProgram("printf '7' > input.txt") },
          },
        }
      else if (turn === 2) {
        assert.equal(request.history.filter((message) => message.toolExchange).length, 1)
        yield {
          type: 'tool-call',
          value: {
            id: 'call_node',
            name: 'exec',
            input: {
              code: "import {readFile,writeFile} from 'node:fs/promises'; const n=Number(await readFile('input.txt','utf8')); await writeFile('answer.json',JSON.stringify({answer:n*6})); console.log(n*6)",
            },
          },
        }
      } else yield nativeDone('文件已生成并检查。')
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const options = {
    node: f.node,
    model,

    storage: localContextStorage({ path: join(f.root, 'native.sqlite') }),
    context: { maintenance: false },
    limits: { turns: 6, outputTokens: 4000, timeoutMs: 20000 },
  }
  let runtime = await createRuntime(options)
  t.after(() => runtime.close())
  let session = await runtime.openSession('native')
  const events = []
  for await (const event of session.submit('生成 answer.json')) events.push(event)
  assert(!events.some((event) => event.type === 'error'), JSON.stringify(events))
  assert.deepEqual(JSON.parse(await readFile(join(f.cwd, 'answer.json'), 'utf8')), { answer: 42 })
  assert.equal(requests[2].history.filter((message) => message.toolExchange).length, 2)
  const nodeResult = requests[2].history.find(
    (message) => message.toolResult?.callId === 'call_node'
  )
  assert(nodeResult, 'the delivered output must identify its native tool call')
  assert.equal(nodeResult.toolResult.toolName, 'exec')
  assert.match(nodeResult.content, /42/)
  const nodeSource = requests[2].history.find(
    (message) => message.toolExchange?.calls[0]?.id === 'call_node'
  ).toolExchange.calls[0].input.code
  assert(
    !requests[2].history.some(
      (message) => message.role === 'user' && message.content.includes(nodeSource)
    ),
    'native call source is already present in assistant history'
  )
  assert(events.some((event) => event.type === 'program' && event.kind === 'execute'))
  const trace = await runtime.trace('native', { fullContent: true })
  assert.equal(trace.turns[0].executions[0].source, commandProgram("printf '7' > input.txt"))
  assert.equal(trace.turns[1].executions[0].source, nodeSource)
  assert.match(trace.turns[1].executions[0].processOutput, /42/)
  await runtime.close()
  runtime = await createRuntime({
    ...options,
    storage: localContextStorage({ path: join(f.root, 'native.sqlite') }),
  })
  session = await runtime.openSession('native')
  for await (const event of session.submit('确认收到')) assert.notEqual(event.type, 'error')
  assert(
    requests.at(-1).history.some((message) => message.toolExchange?.calls[0]?.id === 'call_node')
  )
  assert(
    requests.at(-1).history.some((message) => message.toolResult?.callId === 'call_node'),
    'the binding must be reconstructed after reopening the session'
  )
})

test('native independent calls retain a failed command and execute the remaining checks once', async (t) => {
  for (const name of ['shell', 'node'])
    await t.test(name, async (t) => {
      const f = await fixture(t)
      const requests = []
      const runtime = await createRuntime({
        node: f.node,

        context: { maintenance: false },
        storage: localContextStorage({ path: join(f.root, 'independent.sqlite') }),
        model: {
          id: 'independent-native',
          nativeTools: true,
          limits: { contextTokens: 128000, inputTokens: 120000, outputTokens: 4000 },
          estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
          async *stream(request) {
            requests.push(request)
            if (requests.length === 1) {
              yield {
                type: 'tool-call',
                value: {
                  id: 'failed-check',
                  name: 'exec',
                  input: {
                    code:
                      name === 'shell'
                        ? commandProgram('exit 7')
                        : "throw new Error('check failed')",
                  },
                },
              }
              yield {
                type: 'tool-call',
                value: {
                  id: 'node-check',
                  name: 'exec',
                  input: {
                    code: "import {appendFile} from 'node:fs/promises';await appendFile('checks.txt','node-once\\n');console.log('node checked')",
                  },
                },
              }
              yield {
                type: 'tool-call',
                value: {
                  id: 'shell-check',
                  name: 'exec',
                  input: {
                    code: commandProgram(
                      "printf 'shell-once\\n' >> checks.txt; printf 'shell checked'"
                    ),
                  },
                },
              }
            } else yield nativeDone('一项命令失败，另两项检查均已完成。')
            yield { type: 'finish', reason: 'stop' }
          },
        },
      })
      t.after(() => runtime.close())
      const session = await runtime.openSession('independent')
      const events = []
      for await (const event of session.submit('执行三项独立检查')) events.push(event)
      assert.equal(events.at(-1).status, 'completed')
      assert.equal(requests.length, 2)
      assert.equal(await readFile(join(f.cwd, 'checks.txt'), 'utf8'), 'node-once\nshell-once\n')
      const exchange = requests[1].history.find((message) => message.toolExchange).toolExchange
      assert.deepEqual(
        exchange.results.map((result) => result.id),
        ['failed-check', 'node-check', 'shell-check']
      )
      const failed = requests[1].history.find(
        (message) => message.toolResult?.callId === 'failed-check'
      )
      assert.match(failed.content, /PROGRAM_ERROR/)
      assert.match(failed.content, new RegExp(`"exitCode":1`, 'u'))
      const trace = await runtime.trace('independent', { fullContent: true })
      assert.deepEqual(
        trace.turns[0].executions.map((execution) => execution.status),
        ['failed', 'succeeded', 'succeeded']
      )
    })
})

test('native abnormal process termination stops later calls', async (t) => {
  for (const [name, flags] of [
    ['timeout', { timedOut: true }],
    ['cleanup', { cleanupIncomplete: true }],
    ['signal', { signal: 'SIGKILL' }],
    ['host-error', null],
  ])
    await t.test(name, async (t) => {
      const f = await fixture(t)
      let dispatches = 0
      let turns = 0
      const runtime = await createRuntime({
        node: {
          ...f.node,
          execute: async () => {
            dispatches++
            if (!flags) throw Error('host unavailable')
            return { exitCode: 7, signal: null, stdout: '', stderr: 'host termination', ...flags }
          },
        },

        context: { maintenance: false },
        storage: localContextStorage({ path: join(f.root, 'abnormal.sqlite') }),
        model: {
          id: 'abnormal-native',
          nativeTools: true,
          limits: { contextTokens: 128000, inputTokens: 120000, outputTokens: 4000 },
          estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
          async *stream() {
            if (++turns === 1)
              for (const id of ['first', 'later'])
                yield {
                  type: 'tool-call',
                  value: { id, name: 'exec', input: { code: commandProgram('true') } },
                }
            else yield nativeDone('执行环境中断，后续调用已取消。')
            yield { type: 'finish', reason: 'stop' }
          },
        },
      })
      t.after(() => runtime.close())
      const session = await runtime.openSession('abnormal')
      for await (const event of session.submit('核对终止状态')) assert.notEqual(event.type, 'error')
      assert.equal(dispatches, 1)
      const trace = await runtime.trace('abnormal', { fullContent: true })
      assert.deepEqual(
        trace.turns[0].executions.map((execution) => execution.status),
        ['failed', 'cancelled']
      )
    })
})

test('cancelling a native batch during its first process prevents later calls', async (t) => {
  const f = await fixture(t)
  const controller = new AbortController()
  let started = 0
  let turns = 0
  const runtime = await createRuntime({
    node: {
      ...f.node,
      execute: (request, output, signal) => {
        // 取消后 execa 可能在 stderr 再印一次命令行，按宿主实际启动次数验收。
        started++
        return f.node.execute(
          request,
          (chunk, stream) => {
            output(chunk, stream)
            if (stream !== 'stderr' && chunk.includes('first-started')) controller.abort()
          },
          signal
        )
      },
    },

    context: { maintenance: false },
    storage: localContextStorage({ path: join(f.root, 'cancel-batch.sqlite') }),
    model: {
      id: 'cancel-native-batch',
      nativeTools: true,
      limits: { contextTokens: 128000, inputTokens: 120000, outputTokens: 4000 },
      estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
      async *stream() {
        assert.equal(++turns, 1)
        for (const [id, code] of [
          ['first', "printf 'first-started'; sleep 5; exit 7"],
          ['later', "printf 'must not run' > later.txt"],
        ])
          yield {
            type: 'tool-call',
            value: { id, name: 'exec', input: { code: commandProgram(code) } },
          }
        yield { type: 'finish', reason: 'stop' }
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('cancel-batch')
  const events = []
  for await (const event of session.submit('运行后取消', controller.signal)) events.push(event)
  assert.equal(started, 1)
  assert.equal(events.at(-1).status, 'cancelled')
  await assert.rejects(readFile(join(f.cwd, 'later.txt')), { code: 'ENOENT' })
})

test('native response with a later invalid tool input performs no earlier write', async (t) => {
  const f = await fixture(t)
  let turn = 0
  const runtime = await createRuntime({
    node: f.node,

    storage: localContextStorage({ path: join(f.root, 'invalid-native.sqlite') }),
    context: { maintenance: false },
    model: {
      id: 'invalid-native',
      nativeTools: true,
      limits: { contextTokens: 128000, inputTokens: 120000, outputTokens: 4000 },
      estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
      async *stream() {
        if (++turn === 1) {
          yield {
            type: 'tool-call',
            value: {
              id: 'a',
              name: 'exec',
              input: { code: commandProgram('touch forbidden.txt') },
            },
          }
          yield {
            type: 'tool-call',
            value: { id: 'b', name: 'exec', input: { wrong: 'console.log(1)' } },
          }
        } else yield nativeDone('结束。')
        yield { type: 'finish', reason: 'stop' }
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('invalid')
  for await (const event of session.submit('测试完整响应接收'))
    assert(!(event.type === 'state' && event.status === 'failed'), JSON.stringify(event))
  await assert.rejects(readFile(join(f.cwd, 'forbidden.txt')), { code: 'ENOENT' })
  const trace = await runtime.trace('invalid', { fullContent: true })
  assert.equal(trace.turns[0].executions.length, 0)
  assert.match(trace.turns[0].response.body, /forbidden.txt/)
})

test('cancelling a later native model turn preserves the completed call and never replays its write', async (t) => {
  const f = await fixture(t)
  const controller = new AbortController()
  let turn = 0
  const requests = []
  const runtime = await createRuntime({
    node: f.node,

    storage: localContextStorage({ path: join(f.root, 'cancel-native.sqlite') }),
    context: { maintenance: false },
    model: {
      id: 'cancel-native',
      nativeTools: true,
      limits: { contextTokens: 128000, inputTokens: 120000, outputTokens: 4000 },
      estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
      async *stream(request) {
        requests.push(request)
        if (++turn === 1)
          yield {
            type: 'tool-call',
            value: {
              id: 'write_once',
              name: 'exec',
              input: { code: commandProgram("printf 'once\\n' >> effects.txt") },
            },
          }
        else if (turn === 2) {
          controller.abort()
          return
        } else yield nativeDone('已核对先前的执行结果。')
        yield { type: 'finish', reason: 'stop' }
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('cancel')
  const events = []
  for await (const event of session.submit('执行一次', controller.signal)) events.push(event)
  assert(events.some((event) => event.type === 'state' && event.status === 'cancelled'))
  for await (const event of session.submit('继续确认')) assert.notEqual(event.type, 'error')
  assert.equal(await readFile(join(f.cwd, 'effects.txt'), 'utf8'), 'once\n')
  assert(
    requests.at(-1).history.some((message) => message.toolExchange?.calls[0].id === 'write_once')
  )
})

test('standard Node resolves cwd ESM/npm, writes ordinary files and automatically captures stdout/stderr', async (t) => {
  const f = await fixture(t)
  const dependency = join(f.cwd, 'node_modules', 'fixture-package')
  await mkdir(dependency, { recursive: true })
  await writeFile(
    join(dependency, 'package.json'),
    JSON.stringify({ type: 'module', exports: './index.js' })
  )
  await writeFile(join(dependency, 'index.js'), 'export const value = 42')
  const runner = createNodeCodeRunner(f.node)
  const result = await runner.run(
    request(
      `import {writeFile} from 'node:fs/promises'; import {value} from 'fixture-package'; await writeFile('answer.txt', String(value)); console.log(value); console.error('diagnostic');`
    ),
    noCalls,
    () => {}
  )
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(await readFile(join(f.cwd, 'answer.txt'), 'utf8'), '42')
  assert.equal(result.process.stdout.trim(), '42')
  assert.equal(result.process.stderr.trim(), 'diagnostic')
  assert.match(await readFile(result.process.logPath, 'utf8'), /42/)
})

test('capability discovery uses normal files and dispatch preserves caught host errors', async (t) => {
  const f = await fixture(t)
  const runner = createNodeCodeRunner(f.node)
  const seen = []
  const result = await runner.run(
    request(
      `
    import {readFile} from 'node:fs/promises'; import {join} from 'node:path'; import {pathToFileURL} from 'node:url';
    const dir = process.env.VELAROS_HOST_DIR;
    const catalog = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'));
    const host = await import(pathToFileURL(join(dir,catalog.capabilities[0].client)));
    console.log(await host.read({id:7}));
    try { await host.write({id:8}) } catch (error) { console.log(error.code) }
  `,
      10_000,
      { 'example:host': ['read', 'write'] }
    ),
    async (call, hold) => {
      seen.push(call)
      const release = hold()
      release()
      release()
      return call.operation === 'read'
        ? { value: 'host-value' }
        : { error: { code: 'PERMISSION', message: 'denied' } }
    },
    () => {}
  )
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.match(result.process.stdout, /host-value\nPERMISSION/)
  assert.deepEqual(
    seen.map((call) => call.callId),
    [1, 2]
  )
  assert.deepEqual(
    seen.map((call) => call.input),
    [{ id: 7 }, { id: 8 }]
  )
})

test('approval denial launches no process; approval waiting is outside the program clock', async (t) => {
  let launched = false
  const f = await fixture(t)
  const denied = createNodeCodeRunner({
    ...f.node,
    cwd: f.cwd,
    directory: join(f.root, 'denied'),
    authorize: async () => {
      throw Object.assign(Error('denied'), { code: 'PERMISSION' })
    },
    execute: async () => {
      launched = true
    },
  })
  const result = await denied.run(request('console.log(1)'), noCalls, () => {})
  assert.equal(result.ok, false)
  assert.equal(launched, false)
  // 仅推进审批等待的虚拟时钟；文件系统准备不再依赖 20 ms 内完成的机器速度。
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let approvedWait = false
  const approved = createNodeCodeRunner({
    cwd: f.cwd,
    directory: join(f.root, 'approved'),
    authorize: async () => {
      const waiting = new Promise((resolve) => setTimeout(resolve, 150))
      t.mock.timers.tick(150)
      await waiting
      approvedWait = true
    },
    execute: async (_request, _output, signal) => {
      signal.throwIfAborted()
      return { exitCode: 0, signal: null, stdout: 'approved', stderr: '' }
    },
  })
  let outcome
  try {
    outcome = await approved.run(request('console.log(1)', 20), noCalls, () => {})
  } finally {
    t.mock.timers.reset()
  }
  assert.equal(approvedWait, true)
  assert.equal(outcome.ok, true, JSON.stringify(outcome))
})

test('explicit runtime deadlines reach Node and source reuse restores the default deadline', async (t) => {
  const f = await fixture(t)
  const runtime = await createRuntime({
    node: f.node,

    storage: localContextStorage({ path: join(f.root, 'deadline.sqlite') }),
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('deadline')
  await session.context.append({
    kind: 'user',
    body: 'Validate execution deadlines and current receipts.',
  })
  const first = await session.script({
    execute: { source: 'console.log("deadline-output")', timeoutMs: 4800000 },
  })
  assert.equal(first.execute.timing.requestedTimeoutMs, 4800000)
  assert.equal(first.execute.timing.effectiveTimeoutMs, 4800000)
  assert.equal(first.execute.result.process.exitCode, 0)
  const next = await session.script({ execute: { sourceRef: first.execute.sourceRef } })
  assert.equal(next.execute.timing.effectiveTimeoutMs, CodeSurfaceLimits.timeoutMs)
  assert.equal(next.execute.timing.requestedTimeoutMs, undefined)
  assert.equal(next.execute.result.process.exitCode, 0)
  const stopped = await session.script({
    execute: {
      source:
        'console.log("before-explicit-timeout"); await new Promise(() => {setInterval(() => {}, 1000)})',
      timeoutMs: 3000,
    },
  })
  assert.equal(stopped.execute.result.failed.code, 'TIMEOUT')
  assert.equal(stopped.execute.timing.effectiveTimeoutMs, 3000)
  assert.match(stopped.execute.result.process.stdout, /before-explicit-timeout/)
})

test('timeout and cancellation terminate real Node and retain failure output', async (t) => {
  const f = await fixture(t)
  const runner = createNodeCodeRunner(f.node)
  // Exercise timeout cleanup after output, not the runner's ability to cold-start Node in 300 ms.
  const timeoutMs = 3000
  const timeout = await runner.run(
    request('console.log("before-timeout"); while(true) {}', timeoutMs),
    noCalls,
    () => {}
  )
  assert.equal(timeout.error.code, 'TIMEOUT')
  assert.match(timeout.error.message, new RegExp(`timeout ${timeoutMs} ms`, 'u'))
  assert.match(timeout.process.stdout, /before-timeout/)
  const childSource = 'console.log("child-started"); setInterval(()=>{},1000)'
  const childTimeout = await runner.run(
    request(
      `import {execa} from 'execa'; await execa(process.execPath,['-e',${JSON.stringify(childSource)}],{stdin:'ignore',stdout:'inherit',timeout:60000});`,
      timeoutMs
    ),
    noCalls,
    () => {}
  )
  assert.equal(childTimeout.error.code, 'TIMEOUT')
  assert.match(childTimeout.error.message, new RegExp(`timeout ${timeoutMs} ms`, 'u'))
  assert.match(childTimeout.process.stdout, /child-started/u)
  assert.equal(childTimeout.process.cleanupIncomplete, false)
  const controller = new AbortController()
  const running = runner.run(
    request('console.log("started"); setInterval(()=>{},1000)'),
    noCalls,
    (text) => {
      if (text.includes('started')) controller.abort()
    },
    controller.signal
  )
  const cancelled = await running
  assert.equal(cancelled.error.code, 'ABORTED')
  assert.equal(cancelled.process.cleanupIncomplete, false)
})

test('parallel executions have separate directories, credentials and dispatch identities', async (t) => {
  const f = await fixture(t)
  const runner = createNodeCodeRunner(f.node)
  const source =
    'console.log(JSON.stringify({directory:process.env.VELAROS_HOST_DIR,token:process.env.VELAROS_HOST_TOKEN}))'
  const results = await Promise.all([
    runner.run(request(source), noCalls, () => {}),
    runner.run(request(source), noCalls, () => {}),
  ])
  const [a, b] = results.map((result) => JSON.parse(result.process.stdout))
  assert.notEqual(a.directory, b.directory)
  assert.notEqual(a.token, b.token)
})

test('runtime delivers native output to the next model turn and keeps session scripts in the frame', async (t) => {
  const f = await fixture(t)
  const requests = []
  const runtime = await createRuntime({
    node: f.node,

    storage: localContextStorage({ path: join(f.root, 'state.sqlite') }),
    model: {
      id: 'standard-node-test',
      limits: { contextTokens: 100_000, inputTokens: 90_000, outputTokens: 2000 },
      estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
      async *stream(req) {
        requests.push(req)
        const marker = req.protocol.match(/(@@s\w+) execute/)[1]
        yield {
          type: 'text',
          text:
            requests.length === 1
              ? `${marker} execute()\nconsole.log('native-output-739');\n${marker}`
              : `${marker} done\nVerified.`,
        }
        yield { type: 'finish', reason: 'stop' }
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('node')
  for await (const event of session.submit('Print and check native-output-739.')) void event
  assert.equal(requests.length, 2)
  // 系统层只讲通用工作流，深度选路在实际帧中。
  const workflow = session
    .instructionManifest()
    .blocks.find(({ id }) => id === 'platform.runtime.workflow').text
  assert.equal(requests[0].instructions.split(workflow).length, 2)
  assert.ok(!requests[0].instructions.includes(JSON.stringify(f.cwd)))
  // 可编辑脚本源码放在当轮数据里，不是系统指令。
  const baseInstructions = requests[0].instructions
  assert.match(baseInstructions, /encapsulate once and reuse|可封装复用/)
  assert.match(baseInstructions, /scriptWorkspace\/scripts/)
  assert.doesNotMatch(baseInstructions, /export function project/)
  const originalFrame = JSON.parse(
    requests[0].materials.find((item) => item.origin === 'runtime-view').text
  )
  assert.equal(originalFrame.presentation, 'node')
  assert.ok(originalFrame.partitions.observation.read)
  const support = f.node.observationSupport()
  const live = JSON.parse(requests[0].dynamic.text)
  assert.equal(live.runtime.environment.cwd, f.node.cwd)
  if (support.available) assert.equal(live.current, undefined)
  else assert.deepEqual(live.current.availability, support)
  const ordinaryFrame = structuredClone(originalFrame)
  delete ordinaryFrame.presentation
  const compact = memoryPrompt(JSON.stringify(originalFrame))
  const full = memoryPrompt(JSON.stringify(ordinaryFrame))
  // 包目录是两种表示必须保留的相同事实；新增默认库不能稀释结构压缩率。
  const inventory = JSON.stringify(originalFrame.partitions.runtime.inventory)
  assert.ok(compact.includes(inventory))
  assert.ok(full.includes(inventory))
  for (const name of NodeDefaultPackages) assert.ok(inventory.includes(name), name)
  const compactStructure = compact.length - inventory.length
  const fullStructure = full.length - inventory.length
  assert.ok(compactStructure < fullStructure * 0.55, `${compactStructure}/${fullStructure}`)
  const repeated = memoryPrompt(JSON.stringify(originalFrame), JSON.stringify(originalFrame))
  assert.ok(!repeated.includes(inventory), 'unchanged catalog must not be repeated')
  assert.match(repeated, /unchangedInEarlierFrame/)
  assert.doesNotMatch(compact, /workspace：|observation：|observationAction|workspaceShare/)
  assert.match(requests[0].compiledPrompt, /当前运行状态/)

  const recovery = structuredClone(originalFrame)
  const state = recovery.partitions.runtime
  state.mandatory = [
    {
      id: 'failed',
      operation: 'host.write',
      outcome: 'failed',
      effect: 'partial',
      detail: 'recover-this-partial-write',
    },
    {
      id: 'unknown',
      operation: 'host.send',
      outcome: 'failed',
      effect: 'unknown',
      detail: 'verify-before-retrying',
    },
  ]
  state.jobs = [{ executionId: 'pending-job', status: 'running' }]
  state.goal = { status: 'blocked', objective: 'goal-must-remain', revision: 0 }
  state.progress.stalled = true
  state.progress.feedback = {
    ref: 'failed-program',
    sourceRef: 'failed-source',
    failure: { code: 'PROGRAM_ERROR', message: 'recover-without-replaying-effects' },
    recovery: {
      index: { ref: 'failed-program', pointer: '/recovery/calls' },
      selector: 'invocation',
    },
  }
  const feedbackOnly = structuredClone(originalFrame)
  feedbackOnly.partitions.runtime.progress.feedback = state.progress.feedback
  const feedbackPrompt = memoryPrompt(JSON.stringify(feedbackOnly))
  assert.match(feedbackPrompt, /recover-without-replaying-effects/)
  assert.match(feedbackPrompt, /\/recovery\/calls/)
  state.decision.missing = [{ ref: 'missing-page', reason: 'required-body-unavailable' }]
  state.children = [
    { id: 'child', done: false },
    { id: 'child', done: false },
  ]
  state.modelTool = {
    payload: { emptyArray: [], emptyObject: {}, zero: 0, off: false, missing: null },
  }
  // 人工恢复帧只验证分区投影；不把它当成真实只读采集的隔离证据。
  const observationFailure = 'observation-failure-detail-'.repeat(100)
  recovery.partitions.observation.sourceRef = 'failed-observation-source'
  recovery.partitions.observation.resultRef = 'failed-observation-result'
  recovery.partitions.observation.safety = ['observation-protection-missing']
  recovery.partitions.observation.failure = observationFailure
  recovery.partitions.workspace.capsule.nextObjective = 'workspace-objective'
  const recovered = memoryPrompt(JSON.stringify(recovery))
  for (const important of [
    'recover-this-partial-write',
    'verify-before-retrying',
    'pending-job',
    'goal-must-remain',
    'missing-page',
    'workspace-objective',
  ])
    assert.ok(recovered.includes(important), important)
  assert.ok(!recovered.includes('observation-protection-missing'))
  assert.ok(!recovered.includes('observation-failure-detail-'))
  const projectedObservation = memoryFrameTail(JSON.stringify(recovery))
  assert.ok(projectedObservation.dynamic)
  assert.equal(projectedObservation.dynamic.id, recovery.frameId)
  const { runtime: runtimeData, ...observationData } = JSON.parse(projectedObservation.dynamic.text)
  assert.ok(JSON.stringify(observationData).length <= ObservationLimits.defaultChars)
  assert.equal(runtimeData.environment.preloadedScripts, live.runtime.environment.preloadedScripts)
  const dynamicObservation = observationData.current
  assert.deepEqual(dynamicObservation.safety, ['observation-protection-missing'])
  assert.equal(dynamicObservation.failure, observationFailure.slice(0, 256))
  const projectedState = JSON.parse(recovered.split('runtime：\n')[1].split('\n')[0])
  assert.deepEqual(projectedState.children, state.children)
  assert.deepEqual(projectedState.modelTool, state.modelTool)
  assert.equal(projectedState.goal.revision, 0)
  assert.equal(projectedState.progress.stalled, true)
  assert.match(JSON.stringify(requests[1]), /native-output-739/)
  assert.equal((await session.inspect()).status, 'completed')
})

test('INV-87 native goal text reuses only an exact delivered user input range', () => {
  const objective = '保持完整目标，包括多行文本、Unicode 和重复要求。\n'.repeat(20)
  const prefix = '本页前文：'
  const input = {
    record: { ref: { sessionId: 'session', id: 'input' }, sequence: 1 },
    text: `${prefix}${objective}本页后文`,
    offset: 12,
    totalChars: 2000,
    bodyInHistory: true,
  }
  const goal = {
    id: 'goal',
    revision: 3,
    objective,
    status: 'active',
    reason: '',
    future: { empty: [], off: false, zero: 0, absent: null },
  }
  const frame = {
    presentation: 'node',
    partitions: {
      task: { goals: [input] },
      workspace: { notes: [] },
      observation: {},
      recent: { results: [] },
      runtime: { mandatory: [], goal },
    },
    memoryStatus: {},
  }
  const display = (value) =>
    JSON.parse(memoryPrompt(JSON.stringify(value)).split('runtime：\n')[1].split('\n')[0]).goal
  const original = JSON.stringify(frame)
  const metadata = { ...goal }
  delete metadata.objective
  assert.deepEqual(display(frame), {
    ...metadata,
    objectiveInInput: {
      ref: input.record.ref,
      offset: input.offset + prefix.length,
      chars: objective.length,
    },
  })
  assert.equal(JSON.stringify(frame), original)
  for (const change of [
    (value) => {
      value.partitions.task.goals[0].bodyInHistory = false
    },
    (value) => {
      value.partitions.task.goals[0].text = objective.slice(0, -1)
    },
    (value) => {
      value.partitions.task.goals[0].offset = -1
    },
    (value) => {
      delete value.partitions.task.goals[0].offset
    },
    (value) => {
      value.partitions.task.goals[0].record.ref.id = ''
    },
    (value) => {
      value.partitions.task.goals[0].totalChars = 15
    },
    (value) => {
      value.partitions.runtime.goal.objective += '新的要求'
    },
    (value) => {
      value.partitions.runtime.goal.objective = '保持'
    },
    (value) => {
      value.partitions.runtime.goal.objectiveInInput = { future: true }
    },
  ]) {
    const current = structuredClone(frame)
    change(current)
    assert.deepEqual(display(current), current.partitions.runtime.goal)
  }
  const updated = structuredClone(frame)
  updated.partitions.runtime.goal.status = 'blocked'
  updated.partitions.runtime.goal.reason = '等待用户提供材料'
  assert.equal(display(updated).reason, '等待用户提供材料')
  assert.equal(display(updated).status, 'blocked')
  const legacy = structuredClone(frame)
  delete legacy.presentation
  assert.deepEqual(
    JSON.parse(
      memoryPrompt(JSON.stringify(legacy), undefined, 'zh')
        .split('分区 runtime：\n')[1]
        .split('\n')[0]
    ).goal,
    goal
  )
})

test('host filenames remain stable across catalog order and declarations are ordinary file modules', async (t) => {
  const f = await fixture(t)
  const runner = createNodeCodeRunner(f.node)
  const declaration = `/** 通用宿主约束。 */ declare module 'example:host' {
    export interface Item { readonly value: number; }
    /** 读取实际值。 */ export function read(input: {id: string}): Promise<Item>;
  }`
  const source = `
    import {readFile,readdir} from 'node:fs/promises'; import {join} from 'node:path';
    const root=process.env.VELAROS_HOST_DIR;
    const files=await readdir(root);
    const docs=await readFile(join(root,files.find(name=>name.includes('example')&&name.endsWith('.d.ts'))),'utf8');
    const index=JSON.parse(await readFile(join(root,'index.json'),'utf8')).capabilities;
    const publicEntry=index.find(item=>item.module==='example:public'&&item.member==='shared');
    const client=await readFile(join(root,publicEntry.client),'utf8');
    const directDocs=await readFile(publicEntry.documentationPath,'utf8');
    const directOperation=await readFile(publicEntry.operationPaths.read,'utf8');
    console.log(JSON.stringify({index,docs,client,directDocs,directOperation}));
  `
  const catalogs = []
  for (const operations of [
    { 'example:host': ['read'], 'example-host': ['read'] },
    { 'example-host': ['read'], 'example:host': ['read'] },
  ]) {
    const result = await runner.run(
      {
        ...request(source, 10000, operations),
        packages: [
          {
            specifier: 'example:public',
            exports: { shared: 'example:host', denied: 'example:private' },
          },
        ],
        host: {
          sessionId: 'catalog',
          executionId: 'catalog',
          modules: { 'example:host': { summary: 'example', declarations: declaration } },
        },
      },
      noCalls,
      () => {}
    )
    assert.equal(result.ok, true, JSON.stringify(result))
    const data = JSON.parse(result.process.stdout)
    assert.match(data.docs, /export function read/)
    assert.equal(data.directDocs, data.docs)
    assert.match(data.directOperation, /export function read/)
    assert.match(data.directOperation, /import \{shared as capability\} from "example:public"/)
    assert.match(data.docs, /export interface Item/)
    assert.match(data.docs, /通用宿主约束|读取实际值/)
    assert.doesNotMatch(data.docs, /declare module/)
    assert.match(data.client, /import .*bridge\.mjs/)
    assert.doesNotMatch(data.client, /node:http|VELAROS_HOST_TOKEN/)
    assert.equal(new Set(data.index.map((item) => item.client)).size, 2)
    const publicEntry = data.index.find(
      (item) => item.module === 'example:public' && item.member === 'shared'
    )
    assert.equal(publicEntry.namespace, 'example:host')
    assert.ok(!data.index.some((item) => item.module === 'example:host'))
    assert.deepEqual(publicEntry.operations, ['read'])
    assert(!data.index.some((item) => item.member === 'denied'))
    catalogs.push(publicEntry.client)
  }
  assert.equal(catalogs[0], catalogs[1])
})

test('native I/O remains inside the actual workspace sandbox', {
  skip: process.platform !== 'darwin' && process.platform !== 'linux',
}, async (t) => {
  const f = await fixture(t, {}, 'workspace-write')
  const outside = await mkdtemp(join(homedir(), '.velaros-node-confinement-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  const result = await createNodeCodeRunner(f.node).run(
    request(`
    import {writeFile} from 'node:fs/promises';
    await writeFile('inside.txt','allowed');
    try { await writeFile(${JSON.stringify(join(outside, 'outside.txt'))},'forbidden'); throw Error('escaped') }
    catch(error) { if(error.message==='escaped') throw error; console.log(error.code) }
  `),
    noCalls,
    () => {}
  )
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(await readFile(join(f.cwd, 'inside.txt'), 'utf8'), 'allowed')
  await assert.rejects(readFile(join(outside, 'outside.txt')), { code: 'ENOENT' })
  assert.equal(result.process.confinement.mode, 'workspace-write')
})

test('native bridge rejects missing credentials before dispatch', async (t) => {
  const f = await fixture(t)
  const result = await createNodeCodeRunner(f.node).run(
    request(
      `
    import {request} from 'node:http';
    const status=await new Promise((resolve,reject)=>{
      const req=request({socketPath:process.env.VELAROS_HOST_SOCKET,path:'/',method:'POST'},res=>{res.resume();res.on('end',()=>resolve(res.statusCode))});
      req.on('error',reject);req.end(JSON.stringify({namespace:'test',operation:'read'}));
    });console.log(status);
  `,
      10_000,
      { test: ['read'] }
    ),
    noCalls,
    () => {}
  )
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.process.stdout.trim(), '403')
})

test('native runtime archives long output and bounds escaped preview JSON, including failed programs', async (t) => {
  const f = await fixture(t)
  const runtime = await createRuntime({
    node: f.node,

    storage: localContextStorage({ path: join(f.root, 'large.sqlite') }),
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('large')
  await session.context.append({ kind: 'user', body: 'Check bounded native output' })
  const result = await session.execute({
    source: `console.log('\\0'.repeat(100000));console.error('last-error');process.exitCode=7;`,
  })
  assert.equal(result.checked, true)
  assert.equal(result.result.failed.code, 'PROGRAM_ERROR')
  assert.ok(JSON.stringify(result.result).length <= 60000)
  assert.match(result.result.process.stderr, /last-error/)
  assert.ok((await readFile(result.result.process.logPath)).length > 100000)
})

test('native exec erases TypeScript annotations before running the model script once', async (t) => {
  const f = await fixture(t)
  const requests = []
  const code = `import {appendFile} from 'node:fs/promises'
interface Options { verbose?: boolean }
const run = async (cmd: string, args: string[], opts: any = {}) => ({cmd, args, ...opts})
const output = await run('node', ['--version'], {verbose:true} satisfies Options)
await appendFile('calls.txt', JSON.stringify(output as object))`
  const runtime = await createRuntime({
    node: f.node,
    context: { maintenance: false },
    storage: localContextStorage({ path: join(f.root, 'typed.sqlite') }),
    model: {
      id: 'typed-native',
      nativeTools: true,
      limits: { contextTokens: 128000, inputTokens: 120000, outputTokens: 4000 },
      estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
      async *stream(request) {
        requests.push(request)
        if (requests.length === 1)
          yield { type: 'tool-call', value: { id: 'typed', name: 'exec', input: { code } } }
        else yield nativeDone('已完成。')
        yield { type: 'finish', reason: 'stop' }
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('typed')
  for await (const event of session.submit('记录调用参数。')) assert.notEqual(event.type, 'error')
  assert.equal(requests.length, 2)
  assert.match(requests[0].instructions + requests[0].protocol, /TypeScript/)
  assert.deepEqual(JSON.parse(await readFile(join(f.cwd, 'calls.txt'), 'utf8')), {
    cmd: 'node',
    args: ['--version'],
    verbose: true,
  })
})

test('native syntax errors do not execute an earlier file mutation', async (t) => {
  const f = await fixture(t)
  const runtime = await createRuntime({
    node: f.node,

    storage: localContextStorage({ path: join(f.root, 'syntax.sqlite') }),
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('syntax')
  await session.context.append({ kind: 'user', body: 'Check invalid code' })
  await assert.rejects(
    session.execute({
      source:
        "import {writeFile} from 'node:fs/promises';await writeFile('forbidden','x');const = ;",
    }),
    { code: 'SCRIPT_CHECK', executed: false }
  )
  for (const invalid of [
    'const value: number = ;',
    'enum Mode { Read, Write }',
    'const value: string = missingName;',
    "const value: string = 'ok'; await import('velaros:ungranted');",
  ]) {
    await assert.rejects(
      session.execute({
        source:
          "import {writeFile} from 'node:fs/promises';await writeFile('forbidden','x');" + invalid,
      }),
      { code: 'SCRIPT_CHECK', executed: false }
    )
  }
  await assert.rejects(readFile(join(f.cwd, 'forbidden')), { code: 'ENOENT' })
})

test('business children inherit an explicitly enabled Node scope and retain their own process identity', async (t) => {
  const identities = []
  const childEvents = []
  let manifest
  const f = await fixture(t, { output: (value) => identities.push(value.sessionId) })
  function driver(source, inspect) {
    let calls = 0
    return {
      id: 'child-native',
      limits: { contextTokens: 100000, inputTokens: 90000, outputTokens: 2000 },
      estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
      async *stream(req) {
        inspect?.(req)
        const marker = req.protocol.match(/(@@s\w+) execute/)[1]
        assert.match(req.instructions, /Node.js/)
        assert.match(req.instructions, /process.env.VELAROS_HOST_DIR/)
        assert.match(req.instructions, /documentationPath/)
        yield { type: 'reasoning', text: 'Inspect the task inputs.' }
        yield {
          type: 'text',
          text:
            ++calls === 1
              ? `${marker} execute()\n${source}\n${marker}`
              : `${marker} done\nFinished.`,
        }
        yield { type: 'finish', reason: 'stop' }
      },
    }
  }
  const runtime = await createRuntime({
    node: f.node,

    context: { maintenance: false },
    storage: localContextStorage({ path: join(f.root, 'child.sqlite') }),
    model: driver(
      `import {readFile} from 'node:fs/promises';import {pathToFileURL} from 'node:url';const dir=process.env.VELAROS_HOST_DIR;const index=JSON.parse(await readFile(dir+'/index.json','utf8')).capabilities;const api=await import(pathToFileURL(dir+'/'+index.find(item=>item.module==='velaros:agents').client));const job=await api.start({task:'write child proof',profile:'worker'});console.log(await api.wait({id:job.id}));`,
      (req) => {
        const frame = JSON.parse(req.materials.find((item) => item.origin === 'runtime-view').text)
        const delivery = frame.partitions.runtime.children?.[0]?.delivery
        if (!delivery) return
        manifest = delivery
        const displayed = JSON.parse(req.compiledPrompt.split('runtime：\n')[1].split('\n')[0])
        assert.equal(displayed.children[0].delivery.artifactCount, delivery.artifacts.length)
        assert.equal(displayed.children[0].delivery.artifactsInManifest, true)
        assert.equal(displayed.children[0].delivery.artifacts, undefined)
        assert.deepEqual(displayed.children[0].delivery.ref, delivery.ref)
      }
    ),
    agents: {
      onEvent(job, event) {
        childEvents.push({ job: structuredClone(job), event: structuredClone(event) })
        // 展示端不能改变任务身份、正文或运行结局；异常同样不终止真实工作。
        job.id = 'changed-by-observer'
        if (event.type === 'text') event.text = 'changed-by-observer'
        if (event.type === 'reasoning') throw Error('observer unavailable')
      },
      concurrency: 1,
      maxChildren: 1,
      profiles: {
        worker: {
          instructions: 'Host child presentation rule.',
          node: true,
          modules: [],
          model: driver(
            `import {writeFile} from 'node:fs/promises';await writeFile('child-proof.txt','child node');console.log('child-finished');`,
            (req) => assert.match(req.instructions, /Host child presentation rule\./)
          ),
        },
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('parent')
  const parentTurns = []
  for await (const event of session.submit('Delegate the file creation and verify the result.'))
    if (event.type === 'turn') parentTurns.push(event.turnId)
  assert.equal((await session.inspect()).status, 'completed')
  assert.equal((await session.trace(parentTurns[0], 256)).agents[0].task, 'write child proof')
  assert.equal(await readFile(join(f.cwd, 'child-proof.txt'), 'utf8'), 'child node')
  assert.ok(identities.includes('parent'))
  assert.equal(new Set(identities).size, 2)
  assert(childEvents.some(({ event }) => event.type === 'reasoning'))
  assert(childEvents.some(({ event }) => event.type === 'program'))
  assert(
    childEvents.some(({ event }) => event.type === 'accepted' && event.text.includes('Finished.'))
  )
  assert(
    childEvents.every(
      ({ job }) => job.parentSessionId === 'parent' && job.id !== 'changed-by-observer'
    )
  )
  assert(manifest?.artifacts.length > 0)
  const recalled = await session.execute({
    source: `import {materials} from 'velaros:system';console.log(JSON.stringify(JSON.parse((await materials.read({ref:${JSON.stringify(manifest.ref)}})).text).artifacts));`,
  })
  assert.equal(recalled.checked, true)
  assert.equal(recalled.result.process.exitCode, 0)
  assert.deepEqual(JSON.parse(recalled.result.process.stdout), manifest.artifacts)
  // Windows 不允许删除打开的 SQLite 文件；fixture 清目录前先归还运行时。
  await runtime.close()
})

test('Execa command source persists and is reusable by sourceRef', async (t) => {
  const f = await fixture(t)
  const runtime = await createRuntime({
    node: f.node,

    storage: localContextStorage({ path: join(f.root, 'shell.sqlite') }),
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('shell-owner')
  await session.context.append({ kind: 'user', body: 'Write a literal file using an Execa child' })
  const literal = '$literal `quoted` 中文\n'
  const child = `import {writeFile,readFile} from 'node:fs/promises'; await writeFile('literal.txt',${JSON.stringify(literal)}); process.stdout.write(await readFile('literal.txt','utf8'));`
  const receipt = await session.execute({
    source: `import {execa} from 'execa'; await execa(process.execPath,['--input-type=module','-e',${JSON.stringify(child)}],{stdin:'ignore',stdout:'inherit',stderr:'inherit'});`,
  })
  assert.equal(receipt.result.failed, undefined, JSON.stringify(receipt))
  assert.equal(receipt.result.process.stdout, literal)
  assert.equal(await readFile(join(f.cwd, 'literal.txt'), 'utf8'), literal)
  const repeated = await session.execute({ sourceRef: receipt.sourceRef })
  assert.equal(repeated.result.failed, undefined, JSON.stringify(repeated))
  assert.equal(repeated.result.process.stdout, literal)
  assert.equal(await readFile(join(f.cwd, 'literal.txt'), 'utf8'), literal)
})

test('custom modules import by name and denied static imports run no earlier mutation', async (t) => {
  const f = await fixture(t)
  const runner = createNodeCodeRunner(f.node)
  const calls = []
  const result = await runner.run(
    request(
      "import {read} from 'app:record';const same=await import('app:record');console.log(read===same.read, await read({key:'k'}));",
      10000,
      { 'app:record': ['read'] }
    ),
    async (call) => {
      calls.push(call)
      return { value: 42 }
    },
    () => {}
  )
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.process.stdout.trim(), 'true 42')
  assert.equal(calls.length, 1)
  const denied = await runner.run(
    request(
      "import {writeFile} from 'node:fs/promises';import {read} from 'velaros:ungranted';await writeFile('should-not-exist','bad');"
    ),
    noCalls,
    () => {}
  )
  assert.equal(denied.error.code, 'PERMISSION')
  assert.match(denied.error.message, /velaros:ungranted/)
  await assert.rejects(readFile(join(f.cwd, 'should-not-exist')), { code: 'ENOENT' })
})

test('read-only Node uses the same standard library and capability bridge with protected writes and network', async (t) => {
  const f = await fixture(t)
  await writeFile(join(f.cwd, 'readable.txt'), '42')
  const { createServer } = await import('node:net')
  let connections = 0
  const server = createServer((socket) => {
    connections++
    socket.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const port = server.address().port
  const runner = createNodeCodeRunner(f.node)
  let calls = 0
  const result = await runner.run(
    {
      ...request(
        `
    import {readFile,writeFile} from 'node:fs/promises';
    import {connect} from 'node:net';
    import {read} from 'app:record';import {output} from 'velaros';
    let writeDenied=false;try {await writeFile('blocked.txt','bad')} catch {writeDenied=true}
    const networkDenied=await new Promise(resolve=>{const s=connect({host:'127.0.0.1',port:${port}});s.on('connect',()=>{s.destroy();resolve(false)});s.on('error',()=>resolve(true));});
    output({node:process.versions.node, text:await readFile('readable.txt','utf8'), value:await read(),writeDenied,networkDenied});
  `,
        10000,
        { 'app:record': ['read'] }
      ),
      mode: 'observe',
    },
    async () => {
      calls++
      return { value: 7 }
    },
    () => {}
  )
  if (platformHasDefaultConfinement) {
    assert.equal(result.ok, true, JSON.stringify(result))
    const data = result.output.blocks[0].value
    assert.match(data.node, /^\d+\./)
    assert.deepEqual(
      { ...data, node: undefined },
      { node: undefined, text: '42', value: 7, writeDenied: true, networkDenied: true }
    )
    assert.equal(result.process.confinement.mode, 'read-only')
    assert.equal(calls, 1)
  } else {
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.equal(result.error.code, 'SHELL_CONFINEMENT_UNAVAILABLE')
    assert.equal(result.process, undefined)
    assert.equal(calls, 0)
  }
  assert.equal(connections, 0)
  assert.equal(await readFile(join(f.cwd, 'readable.txt'), 'utf8'), '42')
  await assert.rejects(readFile(join(f.cwd, 'blocked.txt')), { code: 'ENOENT' })
})

test('runtime observation uses real Node and retains structured input and output', async (t) => {
  const f = await fixture(t)
  let liveFrame
  const model = {
    id: 'native-observe',
    limits: { contextTokens: 100000, inputTokens: 90000, outputTokens: 2000 },
    estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
    async *stream(req) {
      liveFrame = JSON.parse(req.materials.find((item) => item.origin === 'runtime-view').text)
      const marker = req.protocol.match(/(@@s\w+) execute/)[1]
      yield { type: 'text', text: `${marker} done\nVerified.` }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const runtime = await createRuntime({
    node: f.node,
    model,
    context: { maintenance: false },

    storage: localContextStorage({ path: join(f.root, 'observe.sqlite') }),
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('native-observe')
  await session.context.append({ kind: 'user', body: 'Observe with Node' })
  const source =
    "import {input} from 'velaros:program';import {output} from 'velaros';import {writeFile} from 'node:fs/promises';let writeDenied=false;try{await writeFile('observation-write.txt','bad')}catch{writeDenied=true}output({node:typeof process.versions.node,value:input.value,writeDenied})"
  const input = { value: 42 }
  if (!platformHasDefaultConfinement) {
    await assert.rejects(session.observe({ source, input }), { code: 'UNAVAILABLE' })
    await assert.rejects(readFile(join(f.cwd, 'observation-write.txt')), { code: 'ENOENT' })
    return
  }
  const published = await session.observe({ source, input })
  assert.equal(published.status, 'updated', JSON.stringify(published))
  for await (const event of session.submit('Verify the observation')) void event
  assert.equal((await session.inspect()).status, 'completed')
  const trace = (await runtime.trace('native-observe', { fullContent: true })).turns[0]
  const request = JSON.parse(trace.request.body)
  assert.equal(request.requestAudit.schemaVersion, 3)
  assert.equal(request.frameRef.sessionId, 'native-observe')
  const frameRecord = trace.records.find((record) => record.ref.id === request.frameRef.id)
  const frame = JSON.parse(frameRecord.body)
  assert.equal(frameRecord.title, `context:frame:${frame.frameId}`)
  assert.equal(frame.frameId, liveFrame.frameId)
  assert(!Object.hasOwn(frame, 'partitions'))
  const observation = liveFrame.partitions.observation
  const observed = observation.text
  const sourceRecord = trace.records.find((record) => record.ref.id === observation.sourceRef)
  const resultRecord = trace.records.find((record) => record.ref.id === observation.resultRef)
  const saved = JSON.parse(sourceRecord.body)
  assert.equal(saved.source, source)
  assert.deepEqual(saved.input, input)
  assert.equal(trace.observation.run.source, source)
  const result = JSON.parse(resultRecord.body)
  assert.equal(result.mode, 'observe')
  assert.match(observed, /42/)
  assert.match(observed, /string/)
  assert.equal(trace.observation.run.status, 'succeeded')
  assert.deepEqual(result.output.blocks[0].value, {
    node: 'string',
    value: 42,
    writeDenied: true,
  })
  await assert.rejects(readFile(join(f.cwd, 'observation-write.txt')), { code: 'ENOENT' })
})

test('native child status keeps actionable delivery metadata and recalls the immutable artifact manifest on demand', () => {
  const artifacts = Array.from({ length: 16 }, (_, index) => ({
    kind: index % 2 ? 'script' : 'evidence',
    ref: { sessionId: 'parent', id: `artifact-${index}` },
    objectId: String(index).padStart(64, '0'),
  }))
  // 重复项是原清单的一部分，展示数量不能去重或改写归档。
  artifacts.push(artifacts[0])
  const delivery = {
    schemaVersion: 1,
    kind: 'agent',
    sessionId: 'child',
    parentTaskId: 'task',
    status: 'partial',
    payload: { sessionId: 'parent', id: 'report' },
    artifacts,
    omittedScripts: 4,
    continuation: { operation: 'agents.resume', input: { id: 'child-job' } },
    ref: { sessionId: 'parent', id: 'manifest' },
    future: { empty: [], zero: 0, off: false, absent: null },
  }
  const frame = {
    presentation: 'node',
    partitions: {
      task: { goals: [] },
      workspace: { notes: [] },
      observation: {},
      recent: { results: [] },
      runtime: {
        mandatory: [],
        children: [{ id: 'child-job', status: 'failed', error: 'check remaining work', delivery }],
      },
    },
    memoryStatus: {},
  }
  const original = JSON.stringify(frame)
  const shown = JSON.parse(memoryPrompt(original).split('runtime：\n')[1].split('\n')[0])
  const metadata = { ...delivery }
  delete metadata.artifacts
  assert.deepEqual(shown.children, [
    {
      ...frame.partitions.runtime.children[0],
      delivery: { ...metadata, artifactCount: artifacts.length, artifactsInManifest: true },
    },
  ])
  assert.equal(JSON.stringify(frame), original)
  const legacy = structuredClone(frame)
  delete legacy.presentation
  const full = JSON.parse(
    memoryPrompt(JSON.stringify(legacy), undefined, 'zh')
      .split('分区 runtime：\n')[1]
      .split('\n')[0]
  )
  assert.deepEqual(full.children, frame.partitions.runtime.children)
  for (const change of [
    (value) => {
      delete value.ref
    },
    (value) => {
      value.ref.id = ''
    },
    (value) => {
      value.ref.sessionId = ''
    },
    (value) => {
      value.artifacts = []
    },
  ]) {
    const changed = structuredClone(frame)
    change(changed.partitions.runtime.children[0].delivery)
    const display = JSON.parse(
      memoryPrompt(JSON.stringify(changed)).split('runtime：\n')[1].split('\n')[0]
    )
    assert.deepEqual(display.children, changed.partitions.runtime.children)
  }
})

test('task models never manage environment installation or assume bundled search tools', () => {
  for (const language of ['zh', 'en'])
    for (const projectsBound of [true, false]) {
      for (const execute of [true, false]) {
        const routes = platformWorkflow(language, [], {
          node: true,
          execute,
          observe: true,
          projectsBound,
        })
        assert.doesNotMatch(
          JSON.stringify(routes),
          /rgPath|@vscode\/ripgrep|velaros:environment|platform\/ripgrep/
        )
      }
    }
})

test('default npm packages work in entrypoints, saved files and child Node processes', async (t) => {
  const f = await fixture(t)
  const runner = createNodeCodeRunner(f.node)
  const packages = nodeRuntimePackages.references(nodeRuntimePackages.defaults()).map((pkg) => ({
    name: pkg.name,
    runtimeImport: pkg.runtimeImport,
    error: pkg.error?.message,
  }))
  const workflow = platformWorkflow('en', packages, { node: true, execute: true, observe: false })
  const example = workflow.find(({ id }) => id === 'platform/dev')
  assert.doesNotMatch(example.guidance, /rgPath|project-tools\.js/)
  assert.ok(!packages.some((pkg) => pkg.name === '@vscode/ripgrep'))
  assert.ok(!workflow.some(({ id }) => id === 'platform/execa'))
  const observe = platformWorkflow('en', packages, { node: true, execute: false, observe: true })
  assert.ok(observe.some(({ id }) => id === 'platform/dev'))
  assert.ok(!observe.some(({ id }) => ['platform/project', 'platform/dev-run'].includes(id)))
  const limited = platformWorkflow('en', [], { node: true, execute: true, observe: false })
  assert.doesNotMatch(JSON.stringify(limited), /p\.rg|p\.run/)
  const other = platformWorkflow('en', [], { node: false, execute: true, observe: false })
  assert.doesNotMatch(JSON.stringify(other), /project-tools\.js/)
  const source = `
    import {execa} from 'velaros:npm/execa';
    import {diffLines} from 'diff';
    import {globby} from 'globby';
    import {writeFile} from 'node:fs/promises';
    const changes=diffLines('before\\n','after\\n');
    if(!changes.some(change=>change.added)) throw Error('diff unavailable');
    await writeFile('saved.mjs', "import {execa} from 'execa';import {diffLines} from 'diff';console.log((await execa(process.execPath,['-p','6*7'])).stdout,diffLines('a','b').length);");
    await writeFile('fixture.txt','answer: 42\\nTODO(');
    if(!(await globby(['*.txt'])).includes('fixture.txt')) throw Error('globby failed');
    console.log((await execa(process.execPath,['-p',"require('node:fs').readFileSync('fixture.txt','utf8')"])).stdout);
    const openInput=await execa(process.execPath,['-e',"process.stdin.resume();process.stdin.on('end',()=>console.log('eof'))"],{timeout:250,reject:false});
    if(!openInput.timedOut) throw Error('Expected the native open-stdin child to wait for EOF');
    const closedInput=await execa(process.execPath,['-e',"process.stdin.resume();process.stdin.on('end',()=>console.log('eof'))"],{stdin:'ignore',timeout:2000});
    if(closedInput.stdout!=='eof') throw Error('Noninteractive child did not observe EOF');
    console.log('noninteractive-stdin-passed');
    await writeFile('packages.mjs',"import {diffLines} from 'diff';import {globby} from 'globby';console.log(Boolean(diffLines), (await globby('*.txt')).length, 6*7);");
    console.log((await execa(process.execPath,['packages.mjs'])).stdout);
    const child=await execa(process.execPath,['saved.mjs']);
    console.log(child.stdout);
    const input='raw stdin: 中文 \\"quoted\\" \\\\slash\\nsecond line';
    const piped=await execa(process.execPath,['-e',"process.stdin.setEncoding('utf8');let text='';process.stdin.on('data',chunk=>text+=chunk);process.stdin.on('end',()=>process.stdout.write(JSON.stringify(text)))"],{input,timeout:2000});
    if(JSON.parse(piped.stdout)!==input) throw Error('stdin bytes or EOF lost');
    const failed=await execa(process.execPath,['-e',"process.stderr.write('diagnostic');process.exit(7)"],{reject:false});
    console.log(JSON.stringify({exitCode:failed.exitCode,stderr:failed.stderr}));
  `
  const result = await runner.run(request(source), noCalls, () => {})
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.match(result.process.stdout, /42 2/)
  assert.match(result.process.stdout, /answer: 42/)
  assert.match(result.process.stdout, /noninteractive-stdin-passed/)
  assert.match(result.process.stdout, /true 1 42/)
  assert.match(result.process.stdout, /"exitCode":7,"stderr":"diagnostic"/)
})

test('prettier is not a global fallback and a project can provide its own version', async (t) => {
  const f = await fixture(t)
  const absent = await createNodeCodeRunner(f.node).run(
    request(`
      import assert from 'node:assert/strict';
      import {readFile} from 'node:fs/promises';
      const catalog=JSON.parse(await readFile(process.env.VELAROS_HOST_DIR+'/index.json','utf8'));
      assert.equal(catalog.packages.some(pkg=>pkg.name==='prettier'),false);
      for (const name of ['prettier','velaros:npm/prettier']) {
        let available=false;try {await import(name);available=true} catch {}
        assert.equal(available,false,name);
      }
      export default 'no-global-prettier';
    `),
    noCalls,
    () => {}
  )
  assert.equal(absent.ok, true, JSON.stringify(absent))
  assert.equal(absent.value, 'no-global-prettier')
  const directory = join(f.cwd, 'node_modules', 'prettier')
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify({
      name: 'prettier',
      version: '1.0.0-project',
      type: 'module',
      exports: './index.js',
    })
  )
  await writeFile(join(directory, 'index.js'), "export const version='1.0.0-project';")
  const local = await createNodeCodeRunner(f.node).run(
    request("import {version} from 'prettier';export default version;"),
    noCalls,
    () => {}
  )
  assert.equal(local.ok, true, JSON.stringify(local))
  assert.equal(local.value, '1.0.0-project')
})

test('core defaults use Node file APIs and do not expose removed or host-internal packages', async (t) => {
  const f = await fixture(t)
  for (const name of ['typescript', 'ts-morph', 'prettier'])
    assert.equal(NodeDefaultPackages.includes(name), false)
  const source = `
    import assert from 'node:assert/strict';
    import {mkdir,readFile,writeFile} from 'node:fs/promises';
    import {execa} from 'execa';
    const removed=['yaml','fs-extra','cheerio','csv-parse','csv-stringify','lodash-es','date-fns','p-limit','jszip','zod','typescript','ts-morph','prettier'];
    const catalog=JSON.parse(await readFile(process.env.VELAROS_HOST_DIR+'/index.json','utf8'));
    for(const name of removed) {
      assert.equal(catalog.packages.some(pkg=>pkg.name===name),false);
      await assert.rejects(import(name),{code:'ERR_MODULE_NOT_FOUND'});
      await assert.rejects(import('velaros:npm/'+name),{code:'PERMISSION'});
    }
    await mkdir('nested');
    await writeFile('nested/data.json',JSON.stringify({name:'中文'}));
    assert.equal(JSON.parse(await readFile('nested/data.json','utf8')).name,'中文');
    const child="import assert from 'node:assert/strict';import {createRequire} from 'node:module';const require=createRequire(import.meta.url);for(const name of "+JSON.stringify(removed)+"){await assert.rejects(import(name),{code:'ERR_MODULE_NOT_FOUND'});assert.throws(()=>require(name),{code:'MODULE_NOT_FOUND'});}console.log('removed-packages-unavailable');";
    await writeFile('child.mjs',child);
    console.log((await execa(process.execPath,['child.mjs'],{stdin:'ignore',timeout:10000})).stdout);
  `
  const result = await createNodeCodeRunner(f.node).run(request(source), noCalls, () => {})
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.match(result.process.stdout, /removed-packages-unavailable/)
})

test('standard package references expose installed versions, original docs and declarations on demand', async (t) => {
  const f = await fixture(t)
  const result = await createNodeCodeRunner(f.node).run(
    request(`
    import {readFile} from 'node:fs/promises';
    import {join} from 'node:path';
    const catalog=JSON.parse(await readFile(join(process.env.VELAROS_HOST_DIR,'index.json'),'utf8'));
    const refs=await Promise.all(catalog.packages.map(async pkg=>{
      const manifest=JSON.parse(await readFile(pkg.packageJson,'utf8'));
      if(manifest.name!==pkg.name || manifest.version!==pkg.version) throw Error('package identity mismatch');
      if(!(await readFile(pkg.readme,'utf8')).trim()) throw Error('missing package documentation');
      return pkg.name;
    }));
    const execa=catalog.packages.find(pkg=>pkg.name==='execa');
    const manifest=JSON.parse(await readFile(execa.packageJson,'utf8'));
    if(!(await readFile(join(execa.root,manifest.exports.types),'utf8')).includes('execa')) throw Error('missing declaration');
    export default refs;
  `),
    noCalls,
    () => {}
  )
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(result.value.sort(), [...NodeDefaultPackages].sort())
})

test('execution discovery records the real child environment without exposing unrelated variables', async (t) => {
  const hostPath = process.env.PATH
  const selected = join(tmpdir(), 'host commands with spaces')
  const f = await fixture(t, {
    environment: { PATH: selected, PRIVATE_TEST_VALUE: 'private-fixture' },
  })
  const run = await createNodeCodeRunner(f.node).run(
    request(`
    import {readFileSync} from 'node:fs';
    import {execa} from 'execa';
    const catalog=JSON.parse(readFileSync(process.env.VELAROS_HOST_DIR+'/index.json','utf8'));
    const child=JSON.parse((await execa('node',['--input-type=module','-e','console.log(JSON.stringify({node:process.version,executable:process.execPath,cwd:process.cwd(),path:process.env.PATH}))'])).stdout);
    export default {execution:catalog.execution,child};
  `),
    noCalls,
    () => {}
  )
  assert.equal(run.ok, true, JSON.stringify(run))
  const { execution, child } = run.value
  assert.deepEqual(execution, {
    node: child.node,
    executable: child.executable,
    platform: process.platform,
    arch: process.arch,
    cwd: await realpath(f.cwd),
    path: [dirname(child.executable), selected],
  })
  assert.equal(execution.path.join(delimiter), child.path)
  assert(!JSON.stringify(execution).includes('private-fixture'))
  assert.equal(process.env.PATH, hostPath)
})

test('package discovery follows workspace versions, aliases and hidden package manifests', async (t) => {
  const f = await fixture(t)
  for (const name of ['execa', '@vscode/ripgrep']) {
    const root = join(f.cwd, 'node_modules', name)
    await mkdir(root, { recursive: true })
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'aliased-original',
        version: '1.2.3',
        type: 'module',
        exports: './index.js',
      })
    )
    await writeFile(join(root, 'index.js'), 'export const version="1.2.3";')
    await writeFile(join(root, 'README.md'), `Local documentation for ${name}`)
  }
  const result = await createNodeCodeRunner(f.node).run(
    request(`
      import {version} from 'execa';
      import {version as scopedVersion} from '@vscode/ripgrep';
      import {readFileSync} from 'node:fs';
      const catalog=JSON.parse(readFileSync(process.env.VELAROS_HOST_DIR+'/index.json','utf8'));
      export default {version,scopedVersion,catalog};
    `),
    noCalls,
    () => {}
  )
  assert.equal(result.ok, true, JSON.stringify(result))
  const { version, scopedVersion, catalog } = result.value
  assert.equal(version, '1.2.3')
  assert.equal(scopedVersion, version)
  assert.equal(catalog.importer, join(f.cwd, '__velaros_program__.mjs'))
  // An explicit workspace import is still valid, but it must not advertise a host-provided rg.
  assert.ok(!catalog.packages.some((pkg) => pkg.name === '@vscode/ripgrep'))
  const reference = catalog.packages.find((pkg) => pkg.name === 'execa')
  assert.equal(reference.source, 'workspace')
  assert.equal(reference.version, version)
  assert.equal(reference.root, await realpath(join(f.cwd, 'node_modules', 'execa')))
  assert.equal(await readFile(reference.readme, 'utf8'), 'Local documentation for execa')
  assert.equal(catalog.packages.find((pkg) => pkg.name === 'globby').source, 'runtime')
})

test('package discovery uses the exact nested entrypoint, package self-reference and symlinks', async (t) => {
  const f = await fixture(t)
  const nested = join(f.cwd, 'tools')
  const dependency = join(f.root, 'linked-globby')
  await mkdir(join(nested, 'node_modules'), { recursive: true })
  await mkdir(dependency)
  await writeFile(
    join(dependency, 'package.json'),
    JSON.stringify({ name: 'globby', version: '7.8.9', main: 'index.cjs' })
  )
  await writeFile(join(dependency, 'index.cjs'), 'module.exports={version:"7.8.9"};')
  await symlink(dependency, join(nested, 'node_modules', 'globby'), 'dir')
  await writeFile(
    join(nested, 'package.json'),
    JSON.stringify({ name: 'diff', version: '0.0.1', type: 'module', exports: './self.js' })
  )
  await writeFile(join(nested, 'self.js'), 'export const version="0.0.1";')
  const result = await createNodeCodeRunner(f.node).run(
    {
      ...request(`
      import globby from 'globby';
      import {version} from 'diff';
      import {readFileSync} from 'node:fs';
      export default {globby:globby.version,diff:version,catalog:JSON.parse(readFileSync(process.env.VELAROS_HOST_DIR+'/index.json','utf8'))};
    `),
      path: 'tools/entry.mjs',
    },
    noCalls,
    () => {}
  )
  assert.equal(result.ok, true, JSON.stringify(result))
  for (const [name, root] of [
    ['globby', dependency],
    ['diff', nested],
  ]) {
    const reference = result.value.catalog.packages.find((pkg) => pkg.name === name)
    assert.equal(reference.version, result.value[name])
    assert.equal(await realpath(reference.root), await realpath(root))
    assert.equal(reference.source, 'workspace')
  }
})

test('invalid or versionless workspace manifests do not borrow fallback identities or block unrelated code', async (t) => {
  const f = await fixture(t)
  for (const [name, manifest] of [
    ['diff', '{broken'],
    ['globby', '{}'],
  ]) {
    const root = join(f.cwd, 'node_modules', name)
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'package.json'), manifest)
    await writeFile(join(root, 'index.js'), 'module.exports={local:true};')
  }
  const runner = createNodeCodeRunner(f.node)
  const result = await runner.run(
    request(`
    import globby from 'globby';
    import {readFileSync} from 'node:fs';
    export default {local:globby.local,catalog:JSON.parse(readFileSync(process.env.VELAROS_HOST_DIR+'/index.json','utf8'))};
  `),
    noCalls,
    () => {}
  )
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.value.local, true)
  const diff = result.value.catalog.packages.find((pkg) => pkg.name === 'diff')
  assert.equal(diff.source, 'workspace')
  assert.equal(diff.version, undefined)
  assert.ok(diff.error.message)
  assert.equal(
    diff.packageJson,
    join(await realpath(join(f.cwd, 'node_modules', 'diff')), 'package.json')
  )
  const globby = result.value.catalog.packages.find((pkg) => pkg.name === 'globby')
  assert.equal(globby.version, undefined)
  assert.equal(globby.error, undefined)
  const broken = await runner.run(request("import 'diff';"), noCalls, () => {})
  assert.equal(broken.ok, false)
  assert.equal(broken.error.code, 'ERR_INVALID_PACKAGE_CONFIG')
})

test('each execution discovers newly edited self references without a stale host manifest cache', async (t) => {
  const f = await fixture(t)
  const runner = createNodeCodeRunner(f.node)
  const catalog =
    "import {readFileSync} from 'node:fs';const catalog=JSON.parse(readFileSync(process.env.VELAROS_HOST_DIR+'/index.json','utf8'));export default catalog.packages.find(pkg=>pkg.name==='diff');"
  await writeFile(
    join(f.cwd, 'package.json'),
    JSON.stringify({ name: 'initial', type: 'module', exports: './self.js' })
  )
  const initial = await runner.run(request(catalog), noCalls, () => {})
  assert.equal(initial.ok, true, JSON.stringify(initial))
  assert.equal(initial.value.source, 'runtime')
  await writeFile(
    join(f.cwd, 'package.json'),
    JSON.stringify({ name: 'diff', version: '0.0.2', type: 'module', exports: './self.js' })
  )
  await writeFile(join(f.cwd, 'self.js'), "export const version='0.0.2';")
  const edited = await runner.run(
    request(
      `import {version} from 'diff';${catalog}if(version!==catalog.packages.find(pkg=>pkg.name==='diff').version) throw Error('stale identity');`
    ),
    noCalls,
    () => {}
  )
  assert.equal(edited.ok, true, JSON.stringify(edited))
  assert.equal(edited.value.source, 'workspace')
  assert.equal(edited.value.version, '0.0.2')
  assert.equal(await realpath(edited.value.root), await realpath(f.cwd))
})

test('capabilities cannot shadow default npm packages through either registration path', async (t) => {
  const f = await fixture(t)
  const execute = t.mock.method(f.node, 'execute', async () => {
    throw Error('conflicting packages must be rejected before launch')
  })
  const runner = createNodeCodeRunner(f.node)
  for (const specifier of NodeDefaultPackages.flatMap((name) => [name, `${name}/util`])) {
    for (const registration of [
      { operations: { [specifier]: ['run'] } },
      { packages: [{ specifier, exports: {} }] },
    ]) {
      const result = await runner.run(
        { ...request('console.log("must not execute")'), ...registration },
        noCalls,
        () => {}
      )
      assert.equal(result.ok, false)
      assert.equal(result.error.code, 'CONFLICT', JSON.stringify(result))
      assert.equal(result.process, undefined)
    }
  }
  assert.equal(execute.mock.callCount(), 0)
})

test('workspace npm packages take precedence and broken workspace packages report their own failure', async (t) => {
  const f = await fixture(t)
  const path = join(f.cwd, 'node_modules', 'diff')
  await mkdir(path, { recursive: true })
  await writeFile(
    join(path, 'package.json'),
    JSON.stringify({ type: 'module', exports: './index.js' })
  )
  await writeFile(join(path, 'index.js'), "export const localVersion='workspace';")
  const runner = createNodeCodeRunner(f.node)
  const local = await runner.run(
    request("import {localVersion} from 'diff';console.log(localVersion)"),
    noCalls,
    () => {}
  )
  assert.equal(local.ok, true, JSON.stringify(local))
  assert.equal(local.process.stdout.trim(), 'workspace')
  await writeFile(join(path, 'index.js'), "export {missing} from './missing.js';")
  const broken = await runner.run(
    request("import * as diff from 'diff';console.log(diff)"),
    noCalls,
    () => {}
  )
  assert.equal(broken.ok, false)
  assert.match(broken.process.stderr, /missing.js/)
  const globby = join(f.cwd, 'node_modules', 'globby')
  await mkdir(globby)
  await writeFile(
    join(globby, 'package.json'),
    JSON.stringify({ type: 'module', exports: { '.': './index.js' } })
  )
  await writeFile(join(globby, 'index.js'), 'export const version="workspace";')
  const privateSubpath = await runner.run(request("import 'globby/private'"), noCalls, () => {})
  assert.equal(privateSubpath.ok, false)
  assert.equal(privateSubpath.error.code, 'ERR_PACKAGE_PATH_NOT_EXPORTED')
})

test('the model receives actual preloaded script source, including edits and deletions', async (t) => {
  const f = await fixture(t, {
    scripts: [{ name: 'sample.js', content: 'export const original = 1\n', preload: true }],
  })
  const frames = []
  const runtime = await createRuntime({
    node: f.node,
    storage: await createTestStorage(join(f.root, 'script-source')),
    environment: () => ({ projects: JSON.stringify([f.cwd]) }),
    model: {
      id: 'preloaded-script-source',
      limits: { contextTokens: 100_000, inputTokens: 90_000, outputTokens: 2000 },
      estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
      async *stream(req) {
        const frame = JSON.parse(req.dynamic.text)
        const environment = frame.runtime
          ? frame.runtime.environment
          : Object.hasOwn(frame.replace ?? {}, 'environment')
            ? frame.replace.environment
            : { ...frames.at(-1), ...frame.update?.environment }
        frames.push(environment)
        const marker = req.protocol.match(/(@@s\w+) execute/)[1]
        yield { type: 'text', text: `${marker} done\nVerified.` }
        yield { type: 'finish', reason: 'stop' }
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('script-source')
  const send = async (message) => {
    let terminal
    for await (const event of session.submit(message)) terminal = event
    assert.equal(terminal.status, 'completed', JSON.stringify(terminal))
    const preloaded = frames.at(-1).preloadedScripts
    return preloaded ? JSON.parse(preloaded) : []
  }
  const samplePath = join(f.cwd, 'scripts', 'sample.js')
  const sample = (entries) => entries.find(({ module }) => module === './scripts/sample.js')
  const first = await send('Read the initial script catalog.')
  assert.equal(sample(first).source, 'export const original = 1\n')
  const updated = '// Local edit\nexport const replacement = 2\n'
  await writeFile(samplePath, updated)
  const modified = sample(await send('Check the edited script catalog.'))
  assert.equal(modified.source, updated)
  assert.deepEqual(modified.exports, ['replacement'])
  await rm(samplePath)
  assert.equal(sample(await send('Check the script catalog after deletion.')), undefined)
})

test('a task-specific session script may be edited or deleted freely', async (t) => {
  const scriptWorkspace = await mkdtemp(join(tmpdir(), 'velaros-task-scripts-'))
  fixtureRoots.add(scriptWorkspace)
  const f = await fixture(t, { scriptWorkspace })
  const runtime = await createRuntime({
    node: f.node,
    storage: await createTestStorage(join(f.root, 'task-scripts')),
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('task-scripts')
  await session.context.append({ kind: 'user', body: 'Use a reusable script' })
  const setup = await session.execute({
    source: String.raw`
      import {writeFile,readFile} from 'node:fs/promises'
      import {join} from 'node:path'
      const {scriptWorkspace} = JSON.parse(await readFile(join(process.env.VELAROS_HOST_DIR,'index.json'),'utf8'))
      await writeFile(join(scriptWorkspace,'scripts','demo.js'), [
        '// @preload',
        'export const answer = 42',
        '',
      ].join('\n'))
      const {pathToFileURL}=await import('node:url')
      console.log((await import(pathToFileURL(join(scriptWorkspace,'scripts','demo.js')).href)).answer)`,
  })
  assert.equal(setup.result.process.stdout.trim(), '42', JSON.stringify(setup.result))
  const run = await session.execute({
    source: `import {readFile} from 'node:fs/promises'
        const {standard}=JSON.parse(await readFile(process.env.VELAROS_HOST_DIR+'/index.json','utf8'))
        const helper=standard.find(entry=>entry.exports.includes('answer'))
        console.log((await import(helper.module)).answer)`,
  })
  assert.equal(run.result.process.stdout.trim(), '42', JSON.stringify(run.result))
})

test('only explicit Project modules receive project transaction capabilities', async (t) => {
  const f = await fixture(t)
  for (const project of [false, true]) {
    const runtime = await createRuntime(
      await withProjectFixture(
        { node: f.node, storage: await createTestStorage(join(f.root, `scope-${project}`)) },
        { root: f.cwd, enabled: project }
      )
    )
    try {
      const session = await runtime.openSession('scope')
      await session.context.append({
        kind: 'user',
        body: 'Inspect available application capabilities',
      })
      const receipt = await session.execute({
        source:
          "import {readFile} from 'node:fs/promises';console.log(JSON.parse(await readFile(process.env.VELAROS_HOST_DIR+'/index.json','utf8')).capabilities.map(entry=>entry.module));",
      })
      assert.equal(receipt.result.failed, undefined, JSON.stringify(receipt))
      assert.equal(receipt.result.process.stdout.includes('velaros:project'), project)
      assert.doesNotMatch(receipt.result.process.stdout, /velaros:(shell|files)/)
    } finally {
      await runtime.close()
    }
  }
})

test('host project bindings compose independently with selected Skills', async (t) => {
  for (const { names, project } of [
    { names: [], project: false },
    { names: [], project: true },
    { names: [BuiltinSkillNames.browser], project: false },
    { names: [BuiltinSkillNames.browser], project: true },
  ]) {
    const f = await fixture(t, { selectedSkills: names })
    await writeFile(join(f.cwd, 'answer.ts'), 'export const answer: number = "wrong";')
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      'base64'
    )
    await writeFile(join(f.cwd, 'tiny.png'), png)
    await writeFile(join(f.root, 'outside.png'), png)
    const selectedSkillOptions1 = {
      registry: f.registry,
      lease: f.lease,
      hostModules: Object.fromEntries(
        ['velaros:browser', 'velaros:devtools', 'velaros:cdp'].map((name) => [
          name,
          {
            binding: {
              moduleId: name,
              instanceId: 'bound-page',
              generation: 1,
              schemaRevision: '1',
            },
            summary: 'bound fixture',
            operations: {
              identity: {
                summary: 'current binding',
                input: { type: 'object' },
                output: { type: 'string' },
                effects: 'none',
                run: async () => 'bound-page',
              },
            },
          },
        ])
      ),
    }
    const runtime = await createRuntime(
      await withSkillFixture(
        await withProjectFixture(
          { node: f.node, storage: await createTestStorage(join(f.root, 'state')) },
          {
            root: f.cwd,
            enabled: project,
            images: true,
            codeIndex: {
              isAvailable: () => true,
              query: async (input) => ({ action: input.action, revision: 'bound-code-index' }),
            },
          }
        ),
        selectedSkillOptions1
      )
    )
    t.after(() => runtime.close())
    const modules = runtime.modules().items.map((item) => item.binding.moduleId)
    assert.equal(modules.includes('velaros:project'), project)
    assert.equal(modules.includes('velaros:code'), project)
    assert.equal(modules.includes('velaros:browser'), names.includes(BuiltinSkillNames.browser))
    assert.equal(modules.filter((name) => name === 'velaros:images').length, project ? 1 : 0)
    const session = await runtime.openSession('composition')
    await session.context.append({ kind: 'user', body: 'Verify selected workspace capabilities' })
    if (project) {
      const image = await session.execute({
        source:
          "import {view} from 'velaros:images';export default await view({files:[{path:'tiny.png'},{path:'../outside.png'}]});",
      })
      assert.equal(image.result.failed, undefined, JSON.stringify(image))
      assert.equal(image.rawValue.files[0].width, 1)
      assert.deepEqual(image.rawValue.files[0].sent, { width: 1, height: 1 })
      assert.equal(image.rawValue.files[1].error.code, 'PERMISSION')
      const read = await session.execute({
        source:
          "import {readFile} from 'node:fs/promises';export default await readFile('answer.ts','utf8');",
      })
      assert.equal(read.result.failed, undefined, JSON.stringify(read))
      assert.match(read.rawValue, /export const answer/)
    }
    if (names.includes(BuiltinSkillNames.browser)) {
      const page = await session.execute({
        source: "import {identity} from 'velaros:browser';export default await identity({});",
      })
      assert.equal(page.rawValue, 'bound-page')
    }
    if (project) {
      const graph = await session.execute({
        source: `import {analyze} from 'velaros:code';export default await analyze({intent:'cycles'});`,
      })
      assert.equal(graph.result.failed, undefined, JSON.stringify(graph))
      assert.equal(graph.rawValue.action, 'find_cycles')
      assert.equal(graph.rawValue.revision, 'bound-code-index')
      const result = await session.execute({
        source: `import {query} from 'velaros:code';export default await query({intent:'diagnostics',path:'answer.ts'});`,
      })
      assert.equal(result.result.failed, undefined, JSON.stringify(result))
      assert.match(JSON.stringify(result), /2322/)
    }
    const result = await session.execute({
      source: `import {readFile} from 'node:fs/promises';const catalog=JSON.parse(await readFile(process.env.VELAROS_HOST_DIR+'/index.json','utf8'));const unavailable=[];for(const name of ['typescript','ts-morph','prettier','jsonc-parser','@ast-grep/napi','@playwright/test']) {try {await import(name)} catch(error) {if(error.code==='ERR_MODULE_NOT_FOUND') unavailable.push(name);else throw error}}export default {packages:catalog.packages.map(p=>p.name),unavailable};`,
    })
    assert.equal(result.result.failed, undefined, JSON.stringify(result))
    assert.deepEqual(result.rawValue.packages.sort(), [...NodeDefaultPackages].sort())
    assert.deepEqual(result.rawValue.unavailable.sort(), [
      '@ast-grep/napi',
      '@playwright/test',
      'jsonc-parser',
      'prettier',
      'ts-morph',
      'typescript',
    ])
  }
  const f = await fixture(t, { selectedSkills: [BuiltinSkillNames.browser] })
  const selectedSkillOptions2 = { registry: f.registry, lease: f.lease }
  await assert.rejects(
    skillCapabilityModules.create({ ...selectedSkillOptions2, node: f.node }),
    /未绑定/
  )
})

async function languageOwnerFixture(t, owners) {
  const f = await fixture(t)
  const store = join(f.root, 'language-skills')
  await mkdir(store)
  const registry = createSkillRegistry({
    directory: store,
    nodeVersion: process.versions.node,
    packages: nodeRuntimePackages.defaults(),
    lock: createExclusiveSqliteLock(() => new DatabaseSync(join(store, 'lock.sqlite'))),
    installer: {
      install: async () => {
        throw Error('unexpected install')
      },
    },
  })
  const install = async (name, grants, version = '1.0.0') => {
    const directory = join(f.root, `${name}-${version}`)
    await mkdir(directory)
    await writeFile(
      join(directory, 'package.json'),
      JSON.stringify({ name, version, agentSkill: { hostCapabilities: grants } })
    )
    return registry.install({ directory }, new AbortController().signal)
  }
  for (const [name, grants] of Object.entries(owners)) await install(name, grants)
  const skills = await createSkillSession({ registry })
  const queries = []
  let runtime
  try {
    const selectedSkillOptions3 = { registry, lease: skills, session: skills }
    runtime = await createRuntime(
      await withSkillFixture(
        await withProjectFixture(
          {
            node: {
              cwd: f.node.cwd,
              directory: f.node.directory,
              authorize: f.node.authorize,
              execute: f.node.execute.bind(f.node),
              runtime: skills.environment,
              acquireRuntime: (signal) => skills.acquireRuntime(signal),
            },
            storage: await createTestStorage(join(f.root, 'state')),
          },
          {
            root: f.cwd,
            codeIndex: {
              isAvailable: () => true,
              query: async (input, context) => {
                queries.push(context)
                assert.equal(context.project.getRootPath(), await realpath(f.cwd))
                assert.equal(context.sessionId, 'language-owners')
                assert.equal(context.abortSignal.aborted, false)
                return { action: input.action, revision: 'language-owner-fixture' }
              },
            },
            skills: selectedSkillOptions3,
          }
        ),
        selectedSkillOptions3
      )
    )
  } catch (error) {
    await skills.release()
    throw error
  }
  const session = await runtime.openSession('language-owners')
  await session.context.append({ kind: 'user', body: 'Verify current language grant owners' })
  return {
    registry,
    skills,
    queries,
    install,
    query: async (expectedError) => {
      const result = await session.execute({
        source:
          "import {analyze} from 'velaros:code';let result;try {result={value:await analyze({intent:'cycles'})}}catch(error){result={error:{code:error.code,message:error.message}}}export default result;",
      })
      assert.equal(result.result.failed, undefined, JSON.stringify(result))
      if (expectedError)
        assert.equal(result.rawValue?.error?.code, expectedError, JSON.stringify(result))
      else {
        assert.equal(result.rawValue?.error, undefined, JSON.stringify(result))
        assert(result.rawValue?.value, JSON.stringify(result))
      }
      return result.rawValue
    },
    close: async () => {
      await runtime.close()
      await skills.release()
    },
  }
}

test('shared language grants keep the loaded valid owner after another owner is revoked', async (t) => {
  const f = await languageOwnerFixture(t, {
    'language-owner-a': ['project:language:jsts'],
    'language-owner-b': ['project:language:jsts'],
  })
  try {
    await f.skills.activate('language-owner-b', new AbortController().signal)
    const activate = f.skills.activate.bind(f.skills)
    const activations = []
    f.skills.activate = async (name, signal) => {
      activations.push({ name, signal })
      return activate(name, signal)
    }
    assert.equal((await f.query()).value.action, 'find_cycles')
    assert.deepEqual(
      activations.map((item) => item.name),
      ['language-owner-b']
    )
    assert.equal(activations[0].signal, f.queries[0].abortSignal)
    await f.registry.remove('language-owner-a')
    activations.length = 0
    assert.equal((await f.query()).value.action, 'find_cycles')
    assert.deepEqual(
      activations.map((item) => item.name),
      ['language-owner-b']
    )
    assert.equal(activations[0].signal, f.queries[1].abortSignal)
    await f.registry.remove('language-owner-b')
    activations.length = 0
    // ProjectCodeOperations 经 projectFailure 把根 PERMISSION 转成公开的项目原因码。
    const denied = await f.query('PERMISSION_DENIED')
    assert.match(
      denied.error.message,
      /^语言 Skill 授权已失效：project:language:jsts \(call [\da-f-]+:\d+, effect none\)$/u
    )
    assert.deepEqual(activations, [])
    assert.equal(f.queries.length, 2)
  } finally {
    await f.close()
  }
})

test('language grants validate before activation, deduplicate an owner and preserve generation conflicts', async (t) => {
  const grants = ['project:language:jsts', 'project:language:python']
  const f = await languageOwnerFixture(t, { 'language-owner': grants })
  try {
    const assertGranted = f.registry.assertGranted.bind(f.registry)
    const checks = []
    f.registry.assertGranted = async (...args) => {
      await assertGranted(...args)
      checks.push(args[2])
    }
    const activate = f.skills.activate.bind(f.skills)
    const activations = []
    let replaceBeforeActivation = false
    f.skills.activate = async (name, signal) => {
      assert.deepEqual(checks, grants)
      activations.push({ name, signal })
      if (replaceBeforeActivation) await f.install(name, grants, '2.0.0')
      return activate(name, signal)
    }
    assert.equal((await f.query()).value.action, 'find_cycles')
    assert.deepEqual(
      activations.map((item) => item.name),
      ['language-owner']
    )
    assert.equal(activations[0].signal, f.queries[0].abortSignal)
    checks.length = 0
    activations.length = 0
    replaceBeforeActivation = true
    await f.query('CONFLICT')
    assert.deepEqual(
      activations.map((item) => item.name),
      ['language-owner']
    )
    assert.equal(f.queries.length, 1)
  } finally {
    await f.close()
  }
})

test('a revoked later language grant prevents activation of an earlier valid owner', async (t) => {
  const f = await languageOwnerFixture(t, {
    'language-owner-a': ['project:language:jsts'],
    'language-owner-b': ['project:language:python'],
  })
  try {
    await f.registry.remove('language-owner-b')
    const activate = f.skills.activate.bind(f.skills)
    const activations = []
    f.skills.activate = async (name, signal) => {
      activations.push(name)
      return activate(name, signal)
    }
    const denied = await f.query('PERMISSION_DENIED')
    assert.match(
      denied.error.message,
      /^语言 Skill 授权已失效：project:language:python \(call [\da-f-]+:\d+, effect none\)$/u
    )
    assert.deepEqual(activations, [])
    assert.equal(f.queries.length, 0)
  } finally {
    await f.close()
  }
})

test('Python uses the approved workspace and preserves language, data, receipts and deadlines on replay', async (t) => {
  const seen = []
  const f = await fixture(t, {
    authorize: async (request) =>
      seen.push([request.language, request.source, Object.keys(request.environment)]),
  })
  if (!f.node.python) return t.skip('Python 3 not installed')
  const runtime = await createRuntime({
    node: f.node,
    storage: localContextStorage({ path: join(f.root, 'python.sqlite') }),
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('python')
  await session.context.append({ kind: 'user', body: 'Verify Python and Node.' })
  const source = `from pathlib import Path
import json
Path("report.json").write_text(json.dumps([sum(velaros_input),velaros_blobs["raw"]]), encoding="utf-8")
print("总和",sum(velaros_input))`
  const raw = "原文 ' $() \\ \n 🦊"
  const first = await session.execute({ language: 'python', source, input: [1, 2], blobs: { raw } })
  assert.equal(first.result.process?.exitCode, 0, JSON.stringify(first.result))
  assert.match(first.result.process.stdout, /总和 3/)
  assert.deepEqual(seen, [['python', source, []]])
  const next = await session.execute({ sourceRef: first.sourceRef, input: [5, 6] })
  assert.match(next.result.process.stdout, /总和 11/)
  assert.deepEqual(JSON.parse(await readFile(join(f.cwd, 'report.json'), 'utf8')), [11, raw])
  const bad = await session.execute({ language: 'python', source: 'if True print(42)' })
  assert.match(bad.result.process.stderr, /SyntaxError/)
  assert.ok(bad.result.failed)
  const timed = await session.execute({
    language: 'python',
    source: 'import time; print("started"); time.sleep(30)',
    timeoutMs: 1200,
  })
  assert.equal(timed.result.failed.code, 'TIMEOUT')
  assert.match(timed.result.process.stdout, /started/)
  await assert.rejects(session.observe({ sourceRef: first.sourceRef }), { code: 'VALIDATION' })
  await assert.rejects(
    session.execute({ language: 'python', source: 'print(1)', modules: { a: 'bad' } })
  )
  const js = await session.execute({ source: 'console.log(42)' })
  assert.match(js.result.process.stdout, /42/)
})

test('Python cancellation stops the process, rejects unapproved code and never falls back to JS', async (t) => {
  const disabled = await fixture(t, { pythonExecutable: false })
  const program = { ...request("import time; print('ready'); time.sleep(30)"), language: 'python' }
  const rejected = await createNodeCodeRunner(disabled.node).run(program, noCalls, () => {})
  assert.equal(rejected.error.code, 'UNAVAILABLE')
  const f = await fixture(t)
  if (!f.node.python) return t.skip('Python 3 not installed')
  const controller = new AbortController()
  const result = await createNodeCodeRunner(f.node).run(
    program,
    noCalls,
    (text) => {
      if (text.includes('ready')) controller.abort()
    },
    controller.signal
  )
  assert.equal(result.ok, false)
  assert.equal(result.process.cleanupIncomplete, false)
  assert.match(result.process.stdout, /ready/)
  const denied = await fixture(t, {
    authorize: async () => {
      throw new Error('denied')
    },
  })
  const blocked = await createNodeCodeRunner(denied.node).run(program, noCalls, () =>
    assert.fail('unexpected output')
  )
  assert.match(blocked.error.message, /denied/)
  assert.equal(blocked.process, undefined)
})

test('multilingual pipe shares approval, cwd and replay, keeps stderr and host credentials out of stdin', async (t) => {
  const seen = []
  const f = await fixture(t, {
    interpreters: {
      script: { executable: process.execPath, extension: 'mjs' },
      missing: { executable: join(tmpdir(), 'missing-interpreter') },
    },
    authorize: async (request) => seen.push([request.language, request.pipe]),
  })
  assert.ok(f.node.interpreters.includes('script'))
  assert.ok(!f.node.interpreters.includes('missing'))
  const runtime = await createRuntime({
    node: f.node,
    storage: localContextStorage({ path: join(f.root, 'pipe.sqlite') }),
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('pipe')
  await session.context.append({ kind: 'user', body: 'Pipe programs.' })
  const source = `import {readFileSync,writeFileSync} from 'node:fs'
const {input,blobs}=JSON.parse(readFileSync(0,'utf8'))
writeFileSync('shared.txt',blobs.raw)
console.error('warning')
console.log(input*2)`
  const raw = "原文 ' ${x} 🦊"
  const pipe = [
    {
      language: 'node',
      code: `import {readFileSync} from 'node:fs'
if(process.env.VELAROS_HOST_TOKEN || process.env.VELAROS_HOST_SOCKET) process.exit(1)
console.log(JSON.stringify([Number(readFileSync(0,'utf8'))+1,readFileSync('shared.txt','utf8')]))`,
    },
  ]
  const first = await session.execute({
    language: 'script',
    source,
    input: 4,
    blobs: { raw },
    pipe,
  })
  assert.equal(first.result.failed, undefined, JSON.stringify(first.result))
  assert.deepEqual(JSON.parse(first.result.process.stdout), [9, raw])
  assert.deepEqual(seen, [['script', pipe]])
  const replay = await session.execute({ sourceRef: first.sourceRef, input: 10 })
  assert.deepEqual(JSON.parse(replay.result.process.stdout), [21, raw])
  await assert.rejects(session.observe({ sourceRef: first.sourceRef }))
  await assert.rejects(
    session.execute({ source: 'console.log(1)', pipe: [{ language: 'missing', code: 'stop' }] })
  )
  await assert.rejects(
    session.execute({
      source: 'console.log(1)',
      pipe: [{ language: 'node', code: 'x'.repeat(CodeSurfaceLimits.sourceChars) }],
    })
  )
  assert.equal(seen.length, 2)
  if (f.node.python && f.node.interpreters.includes('bash')) {
    const mixed = await session.execute({
      language: 'python',
      source: 'print(sum(velaros_input))',
      input: [3, 4],
      pipe: [
        { language: 'bash', code: 'read n; echo $((n*3))' },
        {
          language: 'node',
          code: "import {readFileSync} from 'node:fs';console.log(Number(readFileSync(0,'utf8'))+1)",
        },
      ],
    })
    assert.equal(mixed.result.process.stdout.trim(), '22', JSON.stringify(mixed.result))
  }
})

test('multilingual pipe never forwards failures, timeout or a truncated preview', async (t) => {
  const f = await fixture(t)
  const runner = createNodeCodeRunner(f.node)
  const sentinel = {
    language: 'node',
    code: "import {writeFileSync} from 'node:fs';writeFileSync('bad','bad')",
  }
  const run = (source, steps, timeout) =>
    runner.run({ ...request(source, timeout), pipe: [...steps, sentinel] }, noCalls, () => {})
  const failed = await run("console.log('ready')", [{ language: 'node', code: 'process.exit(9)' }])
  assert.equal(failed.process.exitCode, 9)
  assert.match(failed.process.stderr, /pipe 2\/3/)
  const large = await run("console.log('x'.repeat(30000))", [])
  assert.equal(large.ok, false)
  assert.match(large.process.stderr, /截断/)
  const timed = await run(
    'console.log(1)',
    [{ language: 'node', code: 'setTimeout(()=>{},30000)' }],
    1000
  )
  assert.equal(timed.error.code, 'TIMEOUT')
  await assert.rejects(readFile(join(f.cwd, 'bad')), { code: 'ENOENT' })
  const disabled = await fixture(t, { interpreters: false })
  const blocked = await createNodeCodeRunner(disabled.node).run(
    { ...request('console.log(1)'), pipe: [sentinel] },
    noCalls,
    () => {}
  )
  assert.equal(blocked.ok, false)
  assert.equal(blocked.process, undefined)
})

test('Python computer uses the granted Kernel binding with image delivery and input validation', async (t) => {
  const f = await fixture(t)
  if (!f.node.python) return t.skip('Python 3 not installed')
  const seen = []
  const data =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a+9sAAAAASUVORK5CYII='
  const runtime = await createRuntime({
    node: f.node,
    storage: localContextStorage({ path: join(f.root, 'computer.sqlite') }),
    modules: [
      {
        binding: {
          moduleId: 'velaros:cua',
          instanceId: 'mock-window',
          generation: 1,
          schemaRevision: '1',
        },
        summary: 'Simulated window',
        operations: {
          list_windows: {
            summary: 'List windows',
            input: { type: 'object' },
            output: { type: 'object' },
            effects: 'none',
            run: () => ({ pid: 7 }),
          },
          get_window_state: {
            summary: 'Read a synthetic screenshot',
            input: {
              type: 'object',
              properties: { pid: { type: 'integer' } },
              required: ['pid'],
              additionalProperties: false,
            },
            output: { type: 'object' },
            effects: 'none',
            run: (input, call) => {
              seen.push(input.pid)
              call.attach({ type: 'image-data', mediaType: 'image/png', data, label: 'mock' })
              return { title: '测试' }
            },
          },
        },
      },
    ],
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('computer')
  await session.context.append({ kind: 'user', body: 'Inspect the synthetic window.' })
  const receipt = await session.execute({
    language: 'python',
    source: `from velaros import computer
pid = computer.list_windows({})["pid"]
print(computer.get_window_state(pid=pid)["title"])
try:
    computer.get_window_state({"pid":"invalid"})
except RuntimeError as e:
    print(e.code)`,
  })
  assert.equal(receipt.result.failed, undefined, JSON.stringify(receipt.result))
  assert.deepEqual(seen, [7])
  assert.match(receipt.result.process.stdout, /测试\s+INPUT_SCHEMA/)
  assert.equal(receipt.attachments[0].data, data)
})

test('Python computer rejects other namespaces on the server and propagates refusals', async (t) => {
  const f = await fixture(t)
  if (!f.node.python) return t.skip('Python 3 not installed')
  const runner = createNodeCodeRunner(f.node)
  const names = []
  const result = await runner.run(
    {
      ...request(
        `from velaros import computer
try:
    computer.click({"x":1})
except RuntimeError as e:
    print(e.code)
import __main__
__main__.bridge["bindings"][0]["namespace"]="unrelated"
try:
    computer.click({"x":1})
except RuntimeError as e:
    print(e.code)`,
        10000,
        { 'velaros:computer': ['click'], unrelated: ['click'] }
      ),
      language: 'python',
    },
    async (call) => {
      names.push(call.namespace)
      return { error: { code: 'PERMISSION', message: 'refused' } }
    },
    () => {}
  )
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(names, ['velaros:computer'])
  assert.deepEqual(result.process.stdout.trim().split(/\s+/), ['PERMISSION', 'PERMISSION'])
})

test('single-file C compiles after approval, reads pipeline input and stops on compiler failure', async (t) => {
  const f = await fixture(t)
  if (!f.node.interpreters.includes('c')) return t.skip('no C compiler')
  const runner = createNodeCodeRunner(f.node)
  const ok = await runner.run(
    {
      ...request('console.log(14)'),
      pipe: [
        {
          language: 'c',
          code: '#include <stdio.h>\nint main(void) {int n; if (scanf("%d",&n)!=1) return 1; printf("%d",n*3);return 0;}',
        },
      ],
    },
    noCalls,
    () => {}
  )
  assert.equal(ok.process.stdout, '42', JSON.stringify(ok))
  const bad = await runner.run(
    {
      ...request('not a C program'),
      language: 'c',
      pipe: [{ language: 'node', code: "console.log('unexpected')" }],
    },
    noCalls,
    () => {}
  )
  assert.equal(bad.ok, false)
  assert.match(bad.process.stderr, /编译失败/)
})

test('Python and Node share one versioned store and reject stale or ungranted writes', async (t) => {
  const f = await fixture(t)
  if (!f.node.python) return t.skip('Python 3 not installed')
  const runtime = await createRuntime({
    node: f.node,
    storage: await createTestStorage(join(f.root, 'cross-store')),
    stores: (id) => ({ scope: 'shared-test', create: id === 'owner' }),
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('owner')
  await session.context.append({ kind: 'user', body: 'Transfer a JSON record.' })
  const put = await session.execute({
    language: 'python',
    source: `from velaros import store, environment
assert "store" in environment.modules
assert "baseRevision" in store.set.__doc__
s=store.create(name="test")
store.set(store=s["id"],key="rows",baseRevision=0,value=[{"列":7},None,False])
print(s["id"])`,
  })
  assert.equal(put.result.failed, undefined, JSON.stringify(put.result))
  const id = put.result.process.stdout.trim()
  const js = await session.execute({
    input: id,
    source: `import {store} from 'velaros:system'
import {input} from 'velaros:program'
const query={store:input,key:"rows"}
const item=await store.get(query)
console.log(JSON.stringify(item.value))
await store.set({...query,baseRevision:item.revision,value:{total:item.value[0]["列"]*6}})`,
  })
  assert.equal(js.result.failed, undefined, JSON.stringify(js.result))
  assert.deepEqual(JSON.parse(js.result.process.stdout), [{ 列: 7 }, null, false])
  const read = await session.execute({
    language: 'python',
    input: id,
    source: `from velaros import store
try:
    store.set(store=velaros_input,key="rows",baseRevision=1,value="overwritten")
except RuntimeError as e:
    print(e.code)
print(store.get(store=velaros_input,key="rows")["value"]["total"])`,
  })
  assert.match(read.result.process.stdout, /CONFLICT\s+42/, JSON.stringify(read.result))
  const other = await runtime.openSession('other')
  await other.context.append({ kind: 'user', body: 'Check isolation.' })
  const denied = await other.execute({
    language: 'python',
    input: id,
    source: `from velaros import store
assert not hasattr(store,"set") and not hasattr(store,"create")
try:
    store.get(store=velaros_input,key="rows")
except RuntimeError as e:
    print(e.code)`,
  })
  assert.equal(denied.result.process.stdout.trim(), 'STORE_DENIED', JSON.stringify(denied.result))
})

test('Node project imports and dynamic commit input use the authorized operation contract', async (t) => {
  const f = await fixture(t)
  const runtime = await createRuntime(
    await withProjectFixture(
      { node: f.node, storage: await createTestStorage(join(f.root, 'node-commit')) },
      { root: f.cwd }
    )
  )
  t.after(() => runtime.close())
  await writeFile(join(f.cwd, 'note.txt'), 'initial\n')
  const session = await runtime.openSession('files')
  await session.context.append({ kind: 'user', body: 'Edit note.' })
  const invalid = await session.execute({
    source: `import {commit} from 'velaros:/project';
try { await commit(JSON.parse('{"edits":[]}')) }
catch (error) { console.log(error.code, error.message) }`,
  })
  assert.equal(invalid.result.failed, undefined)
  assert.match(invalid.result.process.stdout, /INPUT_SCHEMA.*missing required field changes/u)
  assert.equal(await readFile(join(f.cwd, 'note.txt'), 'utf8'), 'initial\n')
  const valid = await session.execute({
    source: `import {commit} from 'velaros://project';
await commit({changes:[{path:'note.txt',oldText:'initial',newText:'updated'}]})`,
  })
  assert.equal(valid.result.failed, undefined, JSON.stringify(valid.result))
  assert.equal(await readFile(join(f.cwd, 'note.txt'), 'utf8'), 'updated\n')
})

test('Python files use project snapshots, checked commits and undo', async (t) => {
  const f = await fixture(t)
  if (!f.node.python) return t.skip('Python 3 not installed')
  const runtime = await createRuntime(
    await withProjectFixture(
      {
        node: f.node,
        storage: await createTestStorage(join(f.root, 'py-files')),
      },
      { root: f.cwd }
    )
  )
  t.after(() => runtime.close())
  await writeFile(join(f.cwd, 'note.txt'), 'initial\n')
  const session = await runtime.openSession('files')
  await session.context.append({ kind: 'user', body: 'Edit note and undo.' })
  const result = await session.execute({
    language: 'python',
    source: `from velaros import project,files
original=files.read("note.txt")
changed=files.write("note.txt","updated",before=original)
assert files.read("note.txt")=="updated"
try:
    files.write("note.txt","lost",before=original)
except RuntimeError as e:
    print("blocked",e.code)
assert files.read("note.txt")=="updated"
print(project.undo(changeRef=changed["changeRef"])["status"])`,
  })
  assert.equal(result.result.failed, undefined, JSON.stringify(result.result))
  assert.match(result.result.process.stdout, /blocked .+\s+rolled_back/)
  assert.equal(await readFile(join(f.cwd, 'note.txt'), 'utf8'), 'initial\n')
})

test('Python only exposes mounted browser methods and local environment checks do not import packages', async (t) => {
  const f = await fixture(t)
  if (!f.node.python) return t.skip('Python 3 not installed')
  const calls = []
  const result = await createNodeCodeRunner(f.node).run(
    {
      ...request(
        `from velaros import browser,environment
import sys
assert environment.has("fractions") and "fractions" not in sys.modules
assert not environment.has("velaros_missing_fixture")
assert not hasattr(browser,"click") and environment.modules==["browser"]
assert "python" in environment.languages
print(browser.open(url="https://example.test")["title"])`,
        10000,
        { 'velaros:browser': ['open'], 'velaros:cdp': ['send'] }
      ),
      language: 'python',
    },
    async (call) => {
      calls.push(call)
      return { value: { title: 'page' } }
    },
    () => {}
  )
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.process.stdout.trim(), 'page')
  assert.deepEqual(
    calls.map(({ namespace, operation, input }) => [namespace, operation, input]),
    [['velaros:browser', 'open', { url: 'https://example.test' }]]
  )
})

test('Python errors retain evidence and suggest a local alternative without repeating effects', async (t) => {
  const f = await fixture(t)
  if (!f.node.python) return t.skip('Python 3 not installed')
  const runner = createNodeCodeRunner(f.node)
  const run = (source) => runner.run({ ...request(source), language: 'python' }, noCalls, () => {})
  const bad = await run('open("counter","a").write("1")\nimport velaros_missing_fixture')
  assert.match(bad.error.message, /ModuleNotFoundError.*已安装/)
  assert.match(bad.process.stderr, /Traceback/)
  assert.equal(await readFile(join(f.cwd, 'counter'), 'utf8'), '1')
  assert.match((await run('from velaros import browser')).error.message, /environment.modules/)
  assert.match((await run('open("missing.csv")')).error.message, /当前工作目录/)
  const fallback = await runner.run(
    { ...request('print(2)'), language: 'absent' },
    noCalls,
    () => {}
  )
  assert.match(fallback.error.message, /可用语言：node, python/)
})

test('Node missing packages suggest existing dependencies without masking relative import failures', async (t) => {
  const f = await fixture(t)
  const runner = createNodeCodeRunner(f.node)
  const run = (source) => runner.run(request(source), noCalls, () => {})
  const missing = await run("import 'velaros-nonexistent-dependency-probe'")
  assert.equal(missing.error.code, 'ERR_MODULE_NOT_FOUND')
  assert.match(missing.error.message, /runtime.inventory.packages/)
  const relative = await run("import './missing-local.mjs'")
  assert.equal(relative.error.code, 'ERR_MODULE_NOT_FOUND')
  assert.doesNotMatch(relative.error.message, /runtime.inventory.packages/)
})
