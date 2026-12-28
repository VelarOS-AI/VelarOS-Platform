import * as fs from 'node:fs/promises'
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { Database } from 'bun:sqlite'
import { afterEach, expect, spyOn, test } from 'bun:test'
import { execa } from 'execa'

import { AppError } from '@velaros-ai/core/error'
import { createExclusiveSqliteLock } from '@velaros-ai/core/utils/ExclusiveSqliteLock'
import {
  createOperationRuntime,
  type InvocationRecord,
  type OperationContext,
} from '@velaros-ai/kernel'
import type { NodeCodeRunnerOptions } from '@velaros-ai/script'
import {
  createKernelScriptSession,
  createNodeCodeRunner,
  nodeExecutable,
  scriptContractCompiler,
} from '@velaros-ai/script'

import { createLocalShellHost } from '../../execution/local'
import type { SkillDependencyInstaller } from '../contract/requires'
import {
  builtinSkillDirectories,
  BuiltinSkillNames,
  createNpmSkillInstaller,
  createSkillRegistry,
  createSkillSession,
  skillCapabilityModules,
  skillComposition,
  type SkillRegistryApi,
} from '../index'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

test('INV-10 Feature 模块通过宿主 SDK 经 Kernel 派生调用，未声明能力和只读转写均被拒绝', async () => {
  const f = await fixture()
  const module = 'feature:sdk-example'
  const directory = await source(f.root, 'sdk-example', '1.0.0', {
    capabilities: [{ module, entry: 'index.mjs', contract: 'api.d.ts' }],
    sdkCapabilities: ['velaros:widget'],
  })
  await writeFile(
    join(directory, 'index.mjs'),
    `export async function show(input, context) { return context.host.invoke({module:input.module,operation:'show',input:{value:input.value}}) }; export const read = show;`
  )
  await writeFile(
    join(directory, 'api.d.ts'),
    '/** @OperationEffect write @OperationModes execute */\nexport function show(input:{module:string;value:string}):Promise<string>;\n/** @OperationEffect none */\nexport function read(input:{module:string;value:string}):Promise<string>;'
  )
  const installed = await f.registry.install({ directory }, new AbortController().signal)
  const lease = await f.registry.acquire([
    { name: 'sdk-example', generation: installed.generation, grants: [module, 'velaros:widget'] },
  ])
  const node = await nodeOptions(f.root)
  const modules = await skillCapabilityModules.create({ registry: f.registry, lease, node })
  const records = new Map<string, InvocationRecord>()
  let shown = 0
  const kernel = createOperationRuntime({
    modules: [
      ...modules,
      {
        binding: {
          moduleId: 'velaros:widget',
          instanceId: 'sdk-host',
          generation: 1,
          schemaRevision: '1',
        },
        summary: 'SDK fixture',
        operations: {
          show: {
            summary: '展示',
            effects: 'write',
            allowedModes: ['execute'],
            input: { type: 'object' },
            output: { type: 'string' },
            run: async () => {
              shown++
              return 'shown'
            },
          },
        },
      },
    ],
    journal: {
      read: async (_session, id) => records.get(id) ?? null,
      claim: async (prepared) => {
        const previous = records.get(prepared.id)
        if (previous) return previous
        records.set(prepared.id, { phase: 'reserved', prepared })
        return null
      },
      prepare: async (prepared) => {
        records.set(prepared.id, { phase: 'prepared', prepared })
      },
      settle: async (receipt) => {
        records.set(receipt.invocation.id, {
          phase: 'settled',
          prepared: receipt.invocation,
          receipt,
        })
      },
    },
  })
  const invoke = (executionId: string, operation = 'show', target = 'velaros:widget') =>
    createKernelScriptSession({
      runtime: kernel,
      runner: createNodeCodeRunner({ ...node, runtime: lease.environment }),
      sessionId: 'sdk-session',
      executionId,
      allowedModules: [module],
    }).run({
      source: `import {${operation}} from '${module}'; export default await ${operation}({module:${JSON.stringify(target)},value:'diagram'});`,
    })
  try {
    const result = await invoke('sdk-success')
    expect(result.checked && result.rawValue).toBe('shown')
    expect(shown).toBe(1)
    const child = [...records.values()].find(
      (item) => item.prepared.binding.moduleId === 'velaros:widget'
    )!
    expect(child.prepared.sessionId).toBe('sdk-session')
    expect(child.prepared.executionId).toBe('sdk-success')
    expect(child.prepared.id).toContain(':host:')
    const denied = await invoke('sdk-denied', 'show', 'velaros:computer')
    expect(denied.checked && denied.result.failed?.message).toContain('未获授')
    const readonly = await invoke('sdk-readonly', 'read')
    expect(readonly.checked && readonly.result.failed?.message).toContain('只读')
    expect(shown).toBe(1)
    await f.registry.remove('sdk-example')
    const revoked = await invoke('sdk-revoked')
    expect(revoked.checked && revoked.result.failed?.code).toBe('PERMISSION')
  } finally {
    await kernel.dispose()
    await lease.release()
  }
}, 30000)

async function fixture(
  installer: SkillDependencyInstaller = { install: async () => {} },
  builtins = false,
  nodeVersion = '24.15.0'
) {
  const root = await mkdtemp(join(tmpdir(), 'velaros-skills-'))
  roots.push(root)
  const store = join(root, 'store')
  await mkdir(store)
  const create = () =>
    createSkillRegistry({
      directory: store,
      nodeVersion,
      builtins: builtins ? builtinSkillDirectories() : undefined,
      installer,
      lock: createExclusiveSqliteLock(() => new Database(join(store, 'lock.sqlite'))),
    })
  return { root, store, registry: create(), create }
}

async function selectAll(registry: SkillRegistryApi) {
  return (await registry.list()).map((item) => ({
    name: item.manifest.name,
    generation: item.generation,
    grants: item.manifest.contribution.capabilities.map((capability) => capability.module),
  }))
}

async function source(
  root: string,
  name: string,
  version = '1.0.0',
  contribution: object = { packages: [name] }
) {
  const directory = join(root, name.replace('/', '-'), version)
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify({
      name,
      version,
      type: 'module',
      exports: { '.': './index.mjs', './detail': './detail.cjs' },
      agentSkill: contribution,
    })
  )
  await writeFile(
    join(directory, 'index.mjs'),
    `export const version = ${JSON.stringify(version)};`
  )
  await writeFile(
    join(directory, 'detail.cjs'),
    `module.exports = {version:${JSON.stringify(version)}};`
  )
  return directory
}

async function nodeOptions(root: string): Promise<NodeCodeRunnerOptions> {
  const cwd = join(root, 'workspace')
  await mkdir(cwd, { recursive: true })
  return {
    cwd,
    directory: join(root, 'runs'),
    execute: async (request, onOutput, signal) => {
      const result = await execa(nodeExecutable.resolve()!, [request.entrypoint!], {
        cwd,
        env: {
          ...request.environment,
          NODE_OPTIONS: `--import ${JSON.stringify(request.preload)}`,
        },
        reject: false,
        cancelSignal: signal,
      })
      onOutput(result.stdout)
      return { exitCode: result.exitCode ?? null, stdout: result.stdout, stderr: result.stderr }
    },
  }
}

test('a damaged builtin display definition cannot block unrelated skills', async () => {
  const f = await fixture()
  const directory = await source(f.root, 'broken-display')
  await writeFile(join(directory, 'feature.json'), '{')
  const registry = createSkillRegistry({
    directory: f.store,
    builtins: [directory],
    lock: createExclusiveSqliteLock(() => new Database(join(f.store, 'lock.sqlite'))),
    installer: {
      install: async () => {
        throw new Error('unexpected install')
      },
    },
  })
  expect((await registry.list()).map((item) => item.manifest.name)).toEqual(['broken-display'])
  expect(
    (await registry.validate(directory, new AbortController().signal)).category
  ).toBeUndefined()
})

test('companion category survives validation, install and catalog reads without granting operations', async () => {
  const f = await fixture()
  const directory = await source(f.root, 'category-demo')
  const signal = new AbortController().signal
  const write = (category: string) =>
    writeFile(
      join(directory, 'feature.json'),
      JSON.stringify({ schemaVersion: 1, id: 'category-demo', category })
    )
  await write('unknown')
  expect((await f.registry.validate(directory, signal)).category).toBeUndefined()
  await writeFile(
    join(directory, 'feature.json'),
    JSON.stringify({ schemaVersion: 1, id: 'other', category: 'tool' })
  )
  expect((await f.registry.validate(directory, signal)).category).toBeUndefined()
  await write('tool')
  expect((await f.registry.validate(directory, signal)).category).toBe('tool')
  const record = await f.registry.install({ directory }, signal)
  expect(record.manifest.category).toBe('tool')
  expect(record.manifest.contribution.capabilities).toEqual([])
  expect(
    (await f.registry.list()).find((item) => item.manifest.name === 'category-demo')?.manifest
      .category
  ).toBe('tool')
})

test('INV-1 纯说明目录和标准 npm 包使用相同安装索引，来源目录保持原样', async () => {
  const f = await fixture()
  const directory = join(f.root, 'instructions')
  await mkdir(directory)
  await writeFile(
    join(directory, 'SKILL.md'),
    '---\nname: review-guide\ndescription: Review evidence\n---\nRead the actual diff.'
  )
  const instructions = await f.registry.install({ directory }, new AbortController().signal)
  expect(instructions.manifest.contribution.instructions).toBe('SKILL.md')
  expect(await Bun.file(join(directory, 'package.json')).exists()).toBe(false)
  await f.registry.install(
    { directory: await source(f.root, 'numbers') },
    new AbortController().signal
  )
  const lease = await f.registry.acquire(await selectAll(f.registry))
  expect(lease.environment.skills.map((item) => item.name).sort()).toEqual([
    'numbers',
    'review-guide',
  ])
  expect(lease.environment.packages.map((item) => item.name)).toEqual(['numbers'])
  expect(await readFile(join(instructions.directory, 'SKILL.md'), 'utf8')).toContain(
    'Read the actual diff.'
  )
  await lease.release()
})

test('INV-9 按需会话发现全部 Skill，未勾选也能加载，重复并发加载只取得一份环境', async () => {
  const f = await fixture()
  const directory = await source(f.root, 'lazy-proof', '1.0.0', {
    instructions: 'SKILL.md',
    packages: ['lazy-proof'],
  })
  await writeFile(join(directory, 'SKILL.md'), 'Only read this when the task needs proof.')
  await f.registry.install({ directory }, new AbortController().signal)
  const session = await createSkillSession({ registry: f.registry })
  const signal = new AbortController().signal
  expect(session.skills).toHaveLength(0)
  expect(session.environment.packages).toHaveLength(0)
  expect(session.catalog[0]!.manifest.name).toBe('lazy-proof')
  const before = await session.acquireRuntime(signal)
  expect(before.environment.skills).toHaveLength(1)
  const loaded = await Promise.all([
    session.activate('lazy-proof', signal),
    session.activate('lazy-proof', signal),
  ])
  expect(await readFile(join(loaded[0]!.directory, 'SKILL.md'), 'utf8')).toBe(
    'Only read this when the task needs proof.'
  )
  expect(loaded[1]).toEqual(loaded[0])
  expect(session.skills).toHaveLength(1)
  expect(before.environment.packages).toHaveLength(0)
  const after = await session.acquireRuntime(signal)
  expect(after.environment.packages[0]!.name).toBe('lazy-proof')
  expect(after.environment.skills).toBe(before.environment.skills)
  expect(Object.isFrozen(after.environment.skills[0])).toBe(true)
  await f.registry.remove('lazy-proof')
  await expect(session.activate('lazy-proof', signal)).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await Bun.file(join(loaded[0]!.directory, 'SKILL.md')).exists()).toBe(true)
  await Promise.all([session.release(), session.release()])
  await expect(session.activate('lazy-proof', signal)).rejects.toThrow('已关闭')
  await f.registry.collect()
  expect(await Bun.file(join(loaded[0]!.directory, 'SKILL.md')).exists()).toBe(false)
})

test('INV-11 共用能力合同按真实执行会话激活 Skill 并使用各自 Node 环境', async () => {
  const f = await fixture()
  const directory = await source(f.root, 'session-proof', '1.0.0', {
    capabilities: [{ module: 'feature:session-proof', entry: 'index.mjs', contract: 'api.d.ts' }],
    hostCapabilities: ['velaros:browser'],
  })
  await writeFile(
    join(directory, 'index.mjs'),
    'export function identity() { return process.cwd() }'
  )
  await writeFile(
    join(directory, 'api.d.ts'),
    '/** @OperationEffect none */\nexport function identity(): Promise<string>;'
  )
  await f.registry.install({ directory }, new AbortController().signal)
  const main = await createSkillSession({ registry: f.registry })
  const child = await createSkillSession({ registry: f.registry })
  const mainNode = await nodeOptions(join(f.root, 'main'))
  const childNode = await nodeOptions(join(f.root, 'child'))
  const contexts = new Map([
    ['main', { lease: main, session: main, node: mainNode }],
    ['child', { lease: child, session: child, node: childNode }],
  ])
  const modules = await skillCapabilityModules.create({
    registry: f.registry,
    lease: main,
    session: main,
    node: mainNode,
    context: (id) => {
      const current = contexts.get(id)
      if (!current) throw new AppError('NOT_FOUND', 'Unknown execution session')
      return current
    },
    hostModules: {
      'velaros:browser': {
        binding: {
          moduleId: 'velaros:browser',
          instanceId: 'host',
          generation: 1,
          schemaRevision: '1',
        },
        summary: 'session host',
        operations: {
          identity: {
            summary: 'session identity',
            input: { type: 'object' },
            output: { type: 'string' },
            effects: 'none',
            prepare: (input) => input,
            run: (_input, context) => context.invocation.sessionId,
          },
        },
      },
    },
  })
  function call(module: (typeof modules)[number], sessionId: string): OperationContext {
    return {
      invocation: {
        id: sessionId,
        sessionId,
        executionId: sessionId,
        binding: module.binding,
        operation: 'identity',
        input: {},
        inputFingerprint: 'test',
        requestFingerprint: 'test',
      },
      signal: new AbortController().signal,
      recordEffect: () => {},
      attach: () => {},
    }
  }
  try {
    const host = modules.find((module) => module.binding.moduleId === 'velaros:browser')!
    await host.operations.identity!.prepare!({}, { signal: new AbortController().signal })
    expect(main.skills).toHaveLength(0)
    expect(child.skills).toHaveLength(0)
    expect(await host.operations.identity!.run({}, call(host, 'child'))).toBe('child')
    expect(child.skills).toHaveLength(1)
    expect(main.skills).toHaveLength(0)
    const provider = modules.find((module) => module.binding.moduleId === 'feature:session-proof')!
    expect(await provider.operations.identity!.run(null, call(provider, 'child'))).toBe(
      await realpath(childNode.cwd)
    )
    expect(main.skills).toHaveLength(0)
    expect(await provider.operations.identity!.run(null, call(provider, 'main'))).toBe(
      await realpath(mainNode.cwd)
    )
    expect(main.skills).toHaveLength(1)
  } finally {
    await Promise.all([main.release(), child.release()])
  }
}, 30000)

test('INV-9 取消加载的新租约释放失败后仍由会话持有，关闭重试再允许回收', async () => {
  const f = await fixture()
  const installed = await f.registry.install(
    { directory: await source(f.root, 'cancelled-lease') },
    new AbortController().signal
  )
  const abort = new AbortController()
  let releases = 0
  const session = await createSkillSession({
    registry: {
      list: () => f.registry.list(),
      acquire: async (selection) => {
        const lease = await f.registry.acquire(selection)
        if (!selection?.length) return lease
        abort.abort(new Error('loading cancelled'))
        return {
          ...lease,
          release: async () => {
            releases += 1
            if (releases === 1) throw new Error('lease release failed')
            await lease.release()
          },
        }
      },
    },
  })
  try {
    await expect(session.activate('cancelled-lease', abort.signal)).rejects.toThrow(
      'lease release failed'
    )
    expect(session.skills).toHaveLength(0)
    await f.registry.remove('cancelled-lease')
    await f.registry.collect()
    expect(await Bun.file(join(installed.directory, 'index.mjs')).exists()).toBe(true)
  } finally {
    await session.release()
  }
  expect(releases).toBe(2)
  await f.registry.collect()
  expect(await Bun.file(join(installed.directory, 'index.mjs')).exists()).toBe(false)
})

test('INV-9 关闭时首个租约释放失败仍收尾其余租约，失败所有者下次可重试', async () => {
  const f = await fixture()
  const installed = await f.registry.install(
    { directory: await source(f.root, 'release-owners') },
    new AbortController().signal
  )
  const originalFailure = new Error('first lease release failed')
  const attempts: number[] = []
  let initialEnvironment = ''
  const session = await createSkillSession({
    registry: {
      list: () => f.registry.list(),
      acquire: async (selection) => {
        const lease = await f.registry.acquire(selection)
        const owner = attempts.length
        attempts.push(0)
        if (owner === 0) initialEnvironment = lease.environment.id
        return {
          ...lease,
          release: async () => {
            attempts[owner] = attempts[owner]! + 1
            if (owner === 0 && attempts[owner] === 1) throw originalFailure
            await lease.release()
          },
        }
      },
    },
  })
  await session.activate('release-owners', new AbortController().signal)
  const activeEnvironment = session.environment.id
  await f.registry.remove('release-owners')
  const first = session.release()
  expect(session.release()).toBe(first)
  expect(
    await first.then(
      () => undefined,
      (error: unknown) => error
    )
  ).toBe(originalFailure)
  expect(attempts).toEqual([1, 1])
  await expect(session.acquireRuntime(new AbortController().signal)).rejects.toThrow('已关闭')
  await f.registry.collect()
  expect(await Bun.file(join(installed.directory, 'index.mjs')).exists()).toBe(false)
  expect(
    await Bun.file(join(f.store, 'environments', activeEnvironment, 'package.json')).exists()
  ).toBe(false)
  expect(
    await Bun.file(join(f.store, 'environments', initialEnvironment, 'package.json')).exists()
  ).toBe(true)
  await session.release()
  expect(attempts).toEqual([2, 1])
  await f.registry.collect()
  expect(
    await Bun.file(join(f.store, 'environments', initialEnvironment, 'package.json')).exists()
  ).toBe(false)
})

test('INV-1 依赖安装失败与取消都保留原来的安装版本', async () => {
  const f = await fixture({
    install: async () => {
      throw new Error('installer failed')
    },
  })
  await f.registry.install(
    { directory: await source(f.root, 'numbers') },
    new AbortController().signal
  )
  const directory = await source(f.root, 'numbers', '2.0.0')
  const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  manifest.dependencies = { dependency: '1.0.0' }
  await writeFile(join(directory, 'package.json'), JSON.stringify(manifest))
  await expect(f.registry.install({ directory }, new AbortController().signal)).rejects.toThrow(
    'installer failed'
  )
  const signal = AbortSignal.abort(new Error('cancelled'))
  await expect(f.registry.install({ directory }, signal)).rejects.toThrow('cancelled')
  expect((await f.registry.list())[0]!.manifest.version).toBe('1.0.0')
})

test('INV-1 npm 安装和锁文件恢复拒绝不兼容依赖并保留已发布代次', async () => {
  const root = await mkdtemp(join(tmpdir(), 'velaros-skills-local-dependencies-'))
  roots.push(root)
  const store = join(root, 'store')
  await mkdir(store)
  const executable = await realpath(nodeExecutable.resolve()!)
  const npmCli = join(
    dirname(executable),
    process.platform === 'win32'
      ? 'node_modules/npm/bin/npm-cli.js'
      : '../lib/node_modules/npm/bin/npm-cli.js'
  )
  const host = createLocalShellHost({
    cwd: root,
    processConfinement: { mode: 'danger-full-access' },
  })
  try {
    const directory = await source(root, 'portable-install', '1.0.0', { packages: ['local-proof'] })
    const manifestPath = join(directory, 'package.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    manifest.dependencies = { 'local-proof': 'file:vendor/local-proof' }
    manifest.engines = { node: '>=18' }
    await writeFile(manifestPath, JSON.stringify(manifest))
    await mkdir(join(directory, 'vendor/local-proof'), { recursive: true })
    await writeFile(
      join(directory, 'vendor/local-proof/package.json'),
      JSON.stringify({
        name: 'local-proof',
        version: '1.0.0',
        main: 'index.cjs',
        engines: { node: '>=100' },
      })
    )
    await writeFile(join(directory, 'vendor/local-proof/index.cjs'), 'module.exports = 42;')
    const registry = createSkillRegistry({
      directory: store,
      nodeVersion: (await execa(executable, ['-p', 'process.versions.node'])).stdout,
      installer: createNpmSkillInstaller({
        executable,
        npmCli,
        cacheDirectory: join(root, 'npm-cache'),
        host,
      }),
      lock: createExclusiveSqliteLock(() => new Database(join(store, 'lock.sqlite'))),
    })
    const signal = new AbortController().signal
    await expect(registry.install({ directory }, signal)).rejects.toThrow(
      /EBADENGINE|Unsupported engine/iu
    )
    const dependency = join(directory, 'vendor/local-proof/package.json')
    const pkg = JSON.parse(await readFile(dependency, 'utf8'))
    pkg.engines.node = '>=18'
    await writeFile(dependency, JSON.stringify(pkg))
    const installed = await registry.install({ directory }, signal)
    expect(
      (await lstat(join(installed.directory, 'node_modules/local-proof'))).isSymbolicLink()
    ).toBe(false)
    expect(
      (
        await execa(executable, ['-e', "console.log(require('local-proof'))"], {
          cwd: installed.directory,
        })
      ).stdout
    ).toBe('42')
    const lock = await readFile(join(installed.directory, 'package-lock.json'), 'utf8')
    const broken = JSON.parse(lock)
    broken.packages['node_modules/local-proof'].engines.node = '>=100'
    await writeFile(join(directory, 'package-lock.json'), JSON.stringify(broken))
    await expect(registry.install({ directory }, signal)).rejects.toThrow(
      /EBADENGINE|Unsupported engine/iu
    )
    expect((await registry.list())[0]?.generation).toBe(installed.generation)
    await writeFile(join(directory, 'package-lock.json'), lock)
    const restored = await registry.install({ directory }, signal)
    expect(await readFile(join(restored.directory, 'package-lock.json'), 'utf8')).toBe(lock)
    await rm(directory, { recursive: true, force: true })
    expect(
      (await lstat(join(restored.directory, 'node_modules/local-proof'))).isSymbolicLink()
    ).toBe(false)
    expect(
      (
        await execa(executable, ['-e', "console.log(require('local-proof'))"], {
          cwd: restored.directory,
        })
      ).stdout
    ).toBe('42')
  } finally {
    await host.dispose()
  }
}, 30_000)

test('INV-2 升级与卸载保留旧环境文件，租约释放后才能回收', async () => {
  const f = await fixture()
  const first = await f.registry.install(
    { directory: await source(f.root, 'numbers') },
    new AbortController().signal
  )
  const old = await f.registry.acquire(await selectAll(f.registry))
  await f.registry.install(
    { directory: await source(f.root, 'numbers', '2.0.0') },
    new AbortController().signal
  )
  const current = await f.registry.acquire(await selectAll(f.registry))
  expect(current.environment.id).not.toBe(old.environment.id)
  expect(old.environment.packages[0]!.version).toBe('1.0.0')
  await f.registry.remove('numbers')
  await f.registry.collect()
  expect(await Bun.file(join(first.directory, 'index.mjs')).exists()).toBe(true)
  await old.release()
  expect(await f.registry.collect()).toContain(`packages/${first.generation}`)
  expect(await Bun.file(join(first.directory, 'index.mjs')).exists()).toBe(false)
  await current.release()
})

test('INV-3 安装不激活 Skill，会话选择与能力授权互不影响，升级使旧代次失效', async () => {
  const f = await fixture()
  const module = 'skill:example'
  const directory = await source(f.root, 'example', '1.0.0', {
    capabilities: [{ module, entry: 'index.mjs', contract: 'api.d.ts' }],
  })
  await writeFile(
    join(directory, 'api.d.ts'),
    '/** @OperationEffect none */ export function read(): Promise<string>;'
  )
  const record = await f.registry.install({ directory }, new AbortController().signal)
  const empty = await f.registry.acquire()
  const readonly = await f.registry.acquire([
    { name: 'example', generation: record.generation, grants: [] },
  ])
  const authorized = await f.registry.acquire([
    { name: 'example', generation: record.generation, grants: [module] },
  ])
  expect(empty.environment.skills).toHaveLength(0)
  expect(readonly.environment.skills[0]!.capabilities).toEqual([])
  expect(authorized.environment.skills[0]!.capabilities).toEqual([module])
  expect(
    await skillCapabilityModules.create({
      registry: f.registry,
      lease: readonly,
      node: await nodeOptions(f.root),
    })
  ).toHaveLength(0)
  await expect(
    f.registry.acquire([
      { name: 'example', generation: record.generation, grants: ['skill:unknown'] },
    ])
  ).rejects.toThrow('未知')
  await f.registry.install({ directory }, new AbortController().signal)
  await expect(
    f.registry.acquire([{ name: 'example', generation: record.generation, grants: [] }])
  ).rejects.toThrow('重新选择')
  await expect(f.registry.assertGranted('example', record.generation, module)).rejects.toThrow(
    '授权已失效'
  )
  await Promise.all([empty.release(), readonly.release(), authorized.release()])
})

test('INV-4 越界链接和安装后篡改都明确失败', async () => {
  const f = await fixture()
  const directory = await source(f.root, 'example')
  await writeFile(join(f.root, 'outside.txt'), 'outside')
  await symlink(join(f.root, 'outside.txt'), join(directory, 'outside'))
  await expect(f.registry.validate(directory, new AbortController().signal)).rejects.toThrow(
    '越过安装目录'
  )
  await expect(f.registry.install({ directory }, new AbortController().signal)).rejects.toThrow(
    '越过安装目录'
  )
  await rm(join(directory, 'outside'))
  const installed = await f.registry.install({ directory }, new AbortController().signal)
  const installedEntry = join(installed.directory, 'index.mjs')
  const contents = await readFile(installedEntry)
  contents[0] = contents[0]! ^ 1
  await writeFile(installedEntry, contents)
  await expect(f.registry.acquire(await selectAll(f.registry))).rejects.toThrow('安装收据不符')
})

test('INV-4 校验和发布均拒绝不兼容的 Node 版本且旧代次仍可用', async () => {
  const f = await fixture(undefined, false, '24.18.1')
  const signal = new AbortController().signal
  const directory = await source(f.root, 'compatible')
  const path = join(directory, 'package.json')
  const manifest = JSON.parse(await readFile(path, 'utf8'))
  const installed = await f.registry.install({ directory }, signal)
  for (const requirement of ['>=24.22.0', '24.22.0', '<24.18.1', '>=25']) {
    await writeFile(path, JSON.stringify({ ...manifest, engines: { node: requirement } }))
    await expect(f.registry.validate(directory, signal)).rejects.toThrow(/24\.18\.1/u)
    await expect(f.registry.install({ directory }, signal)).rejects.toThrow(/24\.18\.1/u)
    expect((await f.registry.list())[0]?.generation).toBe(installed.generation)
  }
  const lease = await f.registry.acquire(await selectAll(f.registry))
  await lease.release()
})

test('INV-5 公开包冲突不会覆盖另一个 Skill 的版本', async () => {
  const installer: SkillDependencyInstaller = {
    install: async (directory) => {
      const owner = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')).name
      const dependency = join(directory, 'node_modules', 'common')
      await mkdir(dependency, { recursive: true })
      await writeFile(
        join(dependency, 'package.json'),
        JSON.stringify({ name: 'common', version: '1.0.0', main: 'index.js' })
      )
      await writeFile(join(dependency, 'index.js'), `module.exports = ${owner === 'first' ? 1 : 2}`)
    },
  }
  const f = await fixture(installer)
  for (const name of ['first', 'second']) {
    const directory = await source(f.root, name, '1.0.0', { packages: ['common'] })
    const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
    manifest.dependencies = { common: '1.0.0' }
    await writeFile(join(directory, 'package.json'), JSON.stringify(manifest))
    await f.registry.install({ directory }, new AbortController().signal)
  }
  expect((await f.registry.list()).map((skill) => skill.manifest.name)).toEqual(['first', 'second'])
  const selected = await selectAll(f.registry)
  await expect(f.registry.acquire(selected)).rejects.toThrow('已由 first 提供')
  for (const item of selected) await (await f.registry.acquire([item])).release()
  const session = await createSkillSession({ registry: f.registry })
  const signal = new AbortController().signal
  expect(session.skills).toHaveLength(0)
  await session.activate('first', signal)
  await expect(session.activate('second', signal)).rejects.toThrow('已由 first 提供')
  expect((await session.activate('first', signal)).manifest.name).toBe('first')
  expect(session.skills).toHaveLength(1)
  await session.release()
})

test('INV-2 两个注册实例从当前索引发布，互不丢失已安装包', async () => {
  const f = await fixture()
  const second = f.create()
  await f.registry.install(
    { directory: await source(f.root, 'first') },
    new AbortController().signal
  )
  await second.install({ directory: await source(f.root, 'second') }, new AbortController().signal)
  expect((await f.registry.list()).map((skill) => skill.manifest.name).sort()).toEqual([
    'first',
    'second',
  ])
})

test('INV-2 环境中的 ESM、CJS、子路径与保存脚本在真实 Node 进程使用同一版本', async () => {
  const f = await fixture()
  await f.registry.install(
    { directory: await source(f.root, 'numbers') },
    new AbortController().signal
  )
  const lease = await f.registry.acquire(await selectAll(f.registry))
  const cwd = join(f.root, 'workspace')
  await mkdir(cwd)
  await writeFile(join(cwd, 'saved.cjs'), "console.log(require('numbers/detail').version)")
  const runner = createNodeCodeRunner({
    cwd,
    directory: join(f.root, 'runs'),
    runtime: lease.environment,
    execute: async (request, onOutput, signal) => {
      const result = await execa(nodeExecutable.resolve()!, [request.entrypoint!], {
        cwd,
        env: {
          ...request.environment,
          NODE_OPTIONS: `--import ${JSON.stringify(request.preload)}`,
        },
        reject: false,
        cancelSignal: signal,
      })
      onOutput(result.stdout)
      return { exitCode: result.exitCode ?? null, stdout: result.stdout, stderr: result.stderr }
    },
  })
  const outcome = await runner.run(
    {
      source:
        "import {version} from 'numbers'; import {createRequire} from 'node:module'; import {execa} from 'execa'; const require=createRequire(import.meta.url); const child=await execa(process.execPath,['saved.cjs']); console.log(JSON.stringify([version,require('numbers/detail').version,child.stdout]));",
      modules: {},
      operations: {},
      blobs: {},
      timeoutMs: 10_000,
    },
    async () => ({ error: { code: 'PERMISSION', message: 'no calls' } }),
    () => {}
  )
  expect(outcome.error).toBeUndefined()
  expect(outcome.process?.stderr).toBe('')
  expect(outcome.ok).toBe(true)
  expect(outcome.process?.stdout).toContain('["1.0.0","1.0.0","1.0.0"]')
  await lease.release()
})

test('INV-3 第三方能力经过真实 Kernel 和独立 Node，卸载后既有客户端不能继续调用', async () => {
  const f = await fixture()
  const module = 'skill:calculator'
  const directory = await source(f.root, 'calculator', '1.0.0', {
    capabilities: [{ module, entry: 'index.mjs', contract: 'api.d.ts' }],
  })
  await writeFile(
    join(directory, 'index.mjs'),
    'export async function double(input) { return {value:input.value*2,pid:process.pid}; } export async function optional(input={value:7}) { return input.value; } export async function nothing() {} export async function nullable(input) { return input === null; }'
  )
  await writeFile(
    join(directory, 'api.d.ts'),
    '/** 计算二倍并返回进程身份。\n * @OperationEffect none\n */\nexport function double(input: {value:number}): Promise<{value:number;pid:number}>;\n/** @OperationEffect none */\nexport function optional(input?: {value:number}): Promise<number>;\n/** @OperationEffect none */\nexport function nothing(): Promise<void>;\n/** @OperationEffect none */\nexport function nullable(input: {value:number}|null): Promise<boolean>;'
  )
  await f.registry.install({ directory }, new AbortController().signal)
  const lease = await f.registry.acquire(await selectAll(f.registry))
  const node = await nodeOptions(f.root)
  const modules = await skillCapabilityModules.create({ registry: f.registry, lease, node })
  const records = new Map<string, InvocationRecord>()
  const kernel = createOperationRuntime({
    modules,
    journal: {
      read: async (_session, id) => records.get(id) ?? null,
      claim: async (prepared) => {
        const existing = records.get(prepared.id)
        if (existing) return existing
        records.set(prepared.id, { phase: 'reserved', prepared })
        return null
      },
      prepare: async (prepared) => {
        records.set(prepared.id, { phase: 'prepared', prepared })
      },
      settle: async (receipt) => {
        records.set(receipt.invocation.id, {
          phase: 'settled',
          prepared: receipt.invocation,
          receipt,
        })
      },
    },
  })
  try {
    const run = (
      id: string,
      source = `import {double} from '${module}'; export default await double({value:21});`
    ) =>
      createKernelScriptSession({
        runtime: kernel,
        runner: createNodeCodeRunner({ ...node, runtime: lease.environment }),
        sessionId: 'skill-client',
        executionId: id,
        allowedModules: [module],
      }).run({
        source,
      })
    const result = await run('first')
    expect(result.checked).toBe(true)
    if (!result.checked) throw new Error('source should parse')
    expect(result.result.failed).toBeUndefined()
    expect(result.rawValue).toMatchObject({ value: 42 })
    expect((result.rawValue as { pid: number }).pid).not.toBe(process.pid)
    for (const [name, expected] of [
      ['optional', 7],
      ['nothing', null],
      ['nullable', true],
    ] as const) {
      const value = await run(
        name,
        `import {${name}} from '${module}'; export default await ${name}(${name === 'nullable' ? 'null' : ''});`
      )
      if (!value.checked) throw new Error('source should parse')
      expect(value.result.failed).toBeUndefined()
      expect(value.rawValue).toBe(expected)
    }
    await f.registry.remove('calculator')
    const denied = await run('denied')
    expect(denied.checked).toBe(true)
    if (!denied.checked) throw new Error('source should parse')
    expect(denied.result.failed?.message).toContain('授权已失效')
    expect(
      [...records.values()].filter((record) => record.receipt?.outcome === 'succeeded')
    ).toHaveLength(4)
  } finally {
    await kernel.dispose()
    await lease.release()
  }
})

test('INV-4 冻结的环境事实不可修改，替换环境链接后禁止复用', async () => {
  const f = await fixture()
  await f.registry.install(
    { directory: await source(f.root, 'numbers') },
    new AbortController().signal
  )
  const lease = await f.registry.acquire(await selectAll(f.registry))
  expect(Object.isFrozen(lease.environment.packages[0])).toBe(true)
  expect(Object.isFrozen(lease.skills[0]?.manifest.contribution)).toBe(true)
  const target = join(lease.environment.packages[0]!.directory, 'node_modules/numbers')
  await rm(target)
  await symlink(f.root, target, 'junction')
  await expect(f.registry.acquire(await selectAll(f.registry))).rejects.toThrow(
    '环境包目标已被修改'
  )
  await lease.release()
})

test('INV-4 损坏租约不会被当成进程组信号，也不会触发文件回收', async () => {
  const f = await fixture()
  await mkdir(join(f.store, 'leases'), { recursive: true })
  await writeFile(
    join(f.store, 'leases/broken.json'),
    JSON.stringify({ pid: -1, environment: 'bad', generations: [] })
  )
  await expect(f.registry.collect()).rejects.toThrow('环境租约无效')
})

test('INV-2 两个实例并发发布只保留完整安装，冲突后可重试而不丢失更新', async () => {
  const f = await fixture()
  const first = await source(f.root, 'first')
  const second = await source(f.root, 'second')
  const registries = [f.registry, f.create()]
  const directories = [first, second]
  const results = await Promise.allSettled(
    registries.map((registry, i) =>
      registry.install({ directory: directories[i]! }, new AbortController().signal)
    )
  )
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') {
      expect(String(result.reason)).toContain('另一个进程正在修改')
      await registries[index]!.install(
        { directory: directories[index]! },
        new AbortController().signal
      )
    }
  }
  expect((await f.registry.list()).map((item) => item.manifest.name).sort()).toEqual([
    'first',
    'second',
  ])
  const lease = await f.registry.acquire(await selectAll(f.registry))
  expect(lease.environment.packages).toHaveLength(2)
  await lease.release()
})

test('INV-3 第三方合同支持可省略参数并拒绝通过类型导入读取宿主依赖', () => {
  const surface = scriptContractCompiler.compile(
    '/** Optional lookup. @OperationEffect none */\nexport declare function lookup(input?: { id: string }): Promise<string>;',
    'skill:lookup'
  )
  expect(surface.operations.lookup!.input.anyOf?.[0]).toEqual({ type: 'null' })
  expect(() =>
    scriptContractCompiler.compile('export type Host = import("node:fs");', 'skill:lookup')
  ).toThrow('不能导入外部类型')
  expect(() =>
    scriptContractCompiler.compile(
      '/** @OperationEffect none */ export default function read(): string;',
      'skill:lookup'
    )
  ).toThrow('需要具名导出')
})

test('INV-1 说明、标准包和组合 Skill 经真实 Node 发现并调用独立服务', async () => {
  const dependency = dirname(createRequire(import.meta.url).resolve('semver/package.json'))
  const dependencies = {
    semver: JSON.parse(await readFile(join(dependency, 'package.json'), 'utf8')).version,
  }
  const f = await fixture({
    install: async (directory) => {
      await cp(dependency, join(directory, 'node_modules/semver'), {
        recursive: true,
        dereference: true,
      })
    },
  })
  const server = createServer((request, response) => {
    expect(new URL(request.url!, 'http://localhost').searchParams.get('q')).toBe('reviewer')
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify([{ name: 'Release Reviewer', email: 'reviewer@example.test' }]))
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  try {
    const guide = join(f.root, 'guided-review')
    await mkdir(guide)
    await writeFile(
      join(guide, 'SKILL.md'),
      '---\nname: guided-review\ndescription: 按项目标准审查改动\n---\n\n先读取验收标准。'
    )
    const packages = await source(f.root, 'semver-tools', '1.0.0', { packages: ['semver'] })
    const packageManifest = JSON.parse(await readFile(join(packages, 'package.json'), 'utf8'))
    packageManifest.dependencies = dependencies
    await writeFile(join(packages, 'package.json'), JSON.stringify(packageManifest))
    const combined = await source(f.root, 'team-directory', '1.0.0', {
      instructions: 'SKILL.md',
      packages: ['semver'],
      capabilities: [{ module: 'skill:team-directory', entry: 'index.mjs', contract: 'api.d.ts' }],
    })
    await writeFile(
      join(combined, 'SKILL.md'),
      '---\nname: team-directory\ndescription: 查询组织成员\n---\n\n按名称搜索。'
    )
    await writeFile(
      join(combined, 'api.d.ts'),
      '/** @OperationEffect none @OperationModes execute */\nexport function search(input: {query: string}): Promise<Array<{name: string; email: string}>>;'
    )
    await writeFile(
      join(combined, 'index.mjs'),
      `import {readFile} from 'node:fs/promises';
export async function search({query}) {
  const {endpoint} = JSON.parse(await readFile(new URL('./service.json', import.meta.url), 'utf8'));
  const url = new URL(endpoint);
  url.searchParams.set('q', query);
  return (await fetch(url)).json();
}`
    )
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing service address')
    await writeFile(
      join(combined, 'service.json'),
      JSON.stringify({ endpoint: `http://127.0.0.1:${address.port}/members` })
    )
    const manifest = JSON.parse(await readFile(join(combined, 'package.json'), 'utf8'))
    manifest.dependencies = dependencies
    await writeFile(join(combined, 'package.json'), JSON.stringify(manifest))
    const signal = new AbortController().signal
    for (const directory of [guide, packages, combined])
      await f.registry.install({ directory }, signal)
    const lease = await f.registry.acquire(await selectAll(f.registry))
    const node = { ...(await nodeOptions(f.root)), runtime: lease.environment }
    const modules = await skillCapabilityModules.create({ registry: f.registry, lease, node })
    const provider = modules[0]!
    const runner = createNodeCodeRunner(node)
    const result = await runner.run(
      {
        source: `
      import {readFile} from 'node:fs/promises'; import {join} from 'node:path';
      import semver from 'semver'; import {search} from 'skill:team-directory';
      const catalog=JSON.parse(await readFile(join(process.env.VELAROS_HOST_DIR,'index.json'),'utf8'));
      const guide=catalog.skills.find(skill=>skill.name==='guided-review');
      console.log(await readFile(join(guide.directory,guide.instructions),'utf8'));
      export default {fits:semver.satisfies('1.2.3','^1'),people:await search({query:'reviewer'}),count:catalog.skills.length};`,
        timeoutMs: 10000,
        input: undefined,
        modules: {},
        blobs: {},
        mode: 'execute',
        operations: { 'skill:team-directory': ['search'] },
        host: {
          sessionId: 'examples',
          executionId: 'examples',
          modules: {
            'skill:team-directory': {
              summary: provider.summary,
              declarations: provider.surface!.declarations,
            },
          },
        },
      },
      async (call) => {
        const value = await provider.operations.search!.run(call.input, {
          signal: new AbortController().signal,
          invocation: {
            id: 'lookup',
            operation: 'search',
            input: call.input,
            sessionId: 'examples',
            executionId: 'examples',
            binding: provider.binding,
            mode: 'execute',
          },
          recordEffect: () => {},
          recordDiagnostic: () => {},
          recordObservation: () => {},
          attach: () => {},
        })
        return { value }
      },
      () => {}
    )
    expect(result.ok).toBe(true)
    expect(result.value).toEqual({
      fits: true,
      people: [{ name: 'Release Reviewer', email: 'reviewer@example.test' }],
      count: 3,
    })
    expect(result.process?.stdout).toContain('验收标准')
    await lease.release()
  } finally {
    await new Promise<void>((resolveClose, rejectClose) =>
      server.close((error) => (error ? rejectClose(error) : resolveClose()))
    )
  }
})

test('INV-6 静态校验不修改来源，当前索引只在发布成功后通知订阅者', async () => {
  const f = await fixture()
  const signal = new AbortController().signal
  const directory = join(f.root, 'guide')
  await mkdir(directory)
  const original =
    '---\nname: current-guide\ndescription: Current guide\n---\nRead actual evidence.'
  await writeFile(join(directory, 'SKILL.md'), original)
  let notifications = 0
  const release = f.registry.subscribe(() => {
    notifications++
  })
  expect((await f.registry.validate(directory, signal)).name).toBe('current-guide')
  expect(await readFile(join(directory, 'SKILL.md'), 'utf8')).toBe(original)
  expect(await Bun.file(join(directory, 'package.json')).exists()).toBe(false)
  expect(await Bun.file(join(f.store, 'index.json')).exists()).toBe(false)
  const abort = new AbortController()
  abort.abort(new Error('cancelled install'))
  await expect(f.registry.install({ directory }, abort.signal)).rejects.toThrow('cancelled install')
  expect(notifications).toBe(0)
  expect(await f.registry.list()).toEqual([])
  const installed = await f.registry.install({ directory }, signal)
  expect(notifications).toBe(1)
  expect(await f.create().list()).toEqual([installed])
  expect(JSON.parse(await readFile(join(f.store, 'index.json'), 'utf8')).version).toBe(2)
  await expect(f.registry.remove('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect(notifications).toBe(1)
  await f.registry.remove('current-guide')
  expect(notifications).toBe(2)
  release()
  await f.registry.install({ directory }, signal)
  expect(notifications).toBe(2)
})

test('INV-6 静态校验只读取清单，安装收据记录资源的内容散列', async () => {
  const f = await fixture()
  const directory = await source(f.root, 'resource-guide')
  const asset = join(directory, 'resource.bin')
  await writeFile(asset, Buffer.alloc(128 * 1024, 37))
  const signal = new AbortController().signal
  const reads = spyOn(fs, 'readFile')
  try {
    expect((await f.registry.validate(directory, signal)).name).toBe('resource-guide')
    expect(reads.mock.calls.some(([path]) => path === asset)).toBe(false)
    const installed = await f.registry.install({ directory }, signal)
    expect(reads.mock.calls.some(([path]) => path === asset)).toBe(false)
    const receipt = JSON.parse(
      await readFile(join(dirname(installed.directory), 'receipt.json'), 'utf8')
    )
    expect(receipt.files['resource.bin']).toMatch(/^[a-f0-9]{64}$/u)
  } finally {
    reads.mockRestore()
  }
})

test('INV-6 旧安装索引明确拒绝，不转换或覆盖原文件', async () => {
  const f = await fixture()
  const record = await f.registry.install(
    { directory: await source(f.root, 'old-index') },
    new AbortController().signal
  )
  const bytes = JSON.stringify({
    version: 1,
    revision: 1,
    skills: [{ ...record, enabled: true, grants: [] }],
  })
  const path = join(f.store, 'index.json')
  await writeFile(path, bytes)
  await expect(f.registry.list()).rejects.toMatchObject({ code: 'VALIDATION' })
  expect(await readFile(path, 'utf8')).toBe(bytes)
})

test('INV-7 内置身份不能被安装替换或删除，缺失宿主绑定显式失败', async () => {
  const f = await fixture(undefined, true)
  const records = await f.registry.list()
  expect(records.map((record) => record.manifest.name)).toEqual([BuiltinSkillNames.browser])
  expect(records[0]!.builtin).toBe(true)
  await expect(f.registry.remove(BuiltinSkillNames.browser)).rejects.toMatchObject({
    code: 'PERMISSION',
  })
  const directory = await source(f.root, BuiltinSkillNames.browser)
  await expect(
    f.registry.install({ directory }, new AbortController().signal)
  ).rejects.toMatchObject({ code: 'PERMISSION' })
  const lease = await f.registry.acquire(
    skillComposition.select(records, [], [BuiltinSkillNames.browser])
  )
  expect(lease.skills.map((skill) => skill.manifest.name)).toEqual([BuiltinSkillNames.browser])
  expect(lease.environment.packages).toHaveLength(0)
  await expect(
    skillCapabilityModules.create({ registry: f.registry, lease, node: await nodeOptions(f.root) })
  ).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  await lease.release()
  expect(
    skillComposition.select(records, [], [BuiltinSkillNames.browser, BuiltinSkillNames.browser])
  ).toHaveLength(1)
})

test('INV-7 多个 Skill 共用宿主绑定，一份撤销后另一份仍可授权', async () => {
  const f = await fixture()
  for (const name of ['one', 'two'])
    await f.registry.install(
      { directory: await source(f.root, name, '1.0.0', { hostCapabilities: ['velaros:browser'] }) },
      new AbortController().signal
    )
  let lastContext: OperationContext | undefined
  const records = await f.registry.list()
  const lease = await f.registry.acquire(skillComposition.select(records, [], ['one', 'two']))
  const authorizationFailures = new Map<string, unknown>()
  const modules = await skillCapabilityModules.create({
    registry: {
      assertGranted: async (name, generation, module) => {
        if (authorizationFailures.has(name)) throw authorizationFailures.get(name)
        return f.registry.assertGranted(name, generation, module)
      },
    },
    lease,
    node: await nodeOptions(f.root),
    hostModules: {
      'velaros:browser': {
        binding: {
          moduleId: 'velaros:browser',
          instanceId: 'page',
          generation: 1,
          schemaRevision: '1',
        },
        summary: 'fixture',
        operations: {
          identity: {
            summary: 'fixture',
            input: { type: 'object' },
            output: { type: 'string' },
            effects: 'none',
            prepare: async (input) => input,
            observe: async () => 'bound-page',
            run: async (_input, context) => {
              lastContext = context
              return 'bound-page'
            },
          },
        },
      },
    },
  })
  expect(modules).toHaveLength(1)
  const journal = new Map<string, InvocationRecord>()
  const kernel = createOperationRuntime({
    modules,
    journal: {
      read: async (_session, id) => journal.get(id) ?? null,
      claim: async (prepared) => {
        const previous = journal.get(prepared.id)
        if (previous) return previous
        journal.set(prepared.id, { phase: 'reserved', prepared })
        return null
      },
      prepare: async (prepared) => {
        journal.set(prepared.id, { phase: 'prepared', prepared })
      },
      settle: async (receipt) => {
        journal.set(receipt.invocation.id, {
          phase: 'settled',
          prepared: receipt.invocation,
          receipt,
        })
      },
    },
  })
  const node = await nodeOptions(f.root)
  const invoke = (id: string) =>
    createKernelScriptSession({
      runtime: kernel,
      runner: createNodeCodeRunner({ ...node, runtime: lease.environment }),
      sessionId: 'shared',
      executionId: id,
      allowedModules: ['velaros:browser'],
    }).run({
      source: "import {identity} from 'velaros:browser';export default await identity({});",
    })
  try {
    const unavailable = new AppError('UNAVAILABLE', 'Skill 索引读取失败')
    authorizationFailures.set('one', unavailable)
    const first = await invoke('first')
    expect(first).toMatchObject({ checked: true, rawValue: 'bound-page' })
    authorizationFailures.set('two', new AppError('PERMISSION', 'Skill 授权已撤销'))
    await expect(
      modules[0]!.operations.identity!.prepare!({}, { signal: new AbortController().signal })
    ).rejects.toBe(unavailable)
    authorizationFailures.clear()
    await f.registry.remove('one')
    const second = await invoke('second')
    expect(second.checked && second.rawValue).toBe('bound-page')
    await f.registry.remove('two')
    const third = await invoke('third')
    expect(third.checked && third.result.failed?.code).toBe('PERMISSION')
    if (!lastContext) throw new Error('host context missing')
    await expect(
      modules[0]!.operations.identity!.observe!({}, { ...lastContext, recordEffect: () => {} })
    ).rejects.toMatchObject({ code: 'PERMISSION' })
    await expect(
      modules[0]!.operations.identity!.prepare!({}, { signal: new AbortController().signal })
    ).rejects.toMatchObject({ code: 'PERMISSION' })
  } finally {
    await kernel.dispose()
  }
  await lease.release()
})

test('INV-7 未选择的专项包缺少依赖时基础环境仍可使用', async () => {
  const f = await fixture()
  const directory = await source(f.root, 'optional-language', '1.0.0', {
    packages: ['missing-dependency'],
  })
  const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  manifest.dependencies = { 'missing-dependency': '1.0.0' }
  await writeFile(join(directory, 'package.json'), JSON.stringify(manifest))
  const registry = createSkillRegistry({
    directory: f.store,
    nodeVersion: process.versions.node,
    builtins: [directory],
    lock: createExclusiveSqliteLock(() => new Database(join(f.store, 'lock.sqlite'))),
    installer: {
      install: async () => {
        throw new Error('unexpected install')
      },
    },
  })
  const base = await registry.acquire()
  expect(base.environment.packages).toHaveLength(0)
  await base.release()
  await expect(
    registry.acquire(skillComposition.select(await registry.list(), [], ['optional-language']))
  ).rejects.toMatchObject({ code: 'NOT_FOUND' })
})
