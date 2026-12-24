import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { boundaryViolations } from '@velaros-ai/engineering/boundaries'
import { hostBoundaryPlugin } from '@velaros-ai/engineering/archGuard'
import {
  qualityDeadline,
  runQualityProcess,
  createQualityRunner,
} from '@velaros-ai/engineering/quality'
import { runTypecheckPartitions } from '@velaros-ai/engineering/typecheck'
import { runWithConcurrency, discoverTestFiles } from '@velaros-ai/engineering/tests'
import manifest from '@velaros-ai/engineering/package.json' with { type: 'json' }

test('the plugin distinguishes global constructors from local bindings', async () => {
  const { planNamedImportInSource } = await import('@velaros-ai/engineering/guard/plugin')
  for (const [param, kind] of [
    ['', 'insert'],
    ['Boolean', 'blocked'],
  ]) {
    const source = `function f(${param}){return new Boolean(false)}`
    assert.equal(
      planNamedImportInSource('file.ts', source, '', 'Boolean', source.indexOf('new')).kind,
      kind
    )
  }
})
test('all published entrypoints load without a checkout', async () => {
  for (const key of Object.keys(manifest.exports))
    if (key !== './package.json') await import(manifest.name + key.slice(1))
})
test('AST resolves local layers, re-exports, side effects and actual names without scanning examples', () => {
  assert.deepEqual(
    boundaryViolations('src/main/window.ts', 'import icon from "../renderer/icon.png?asset"'),
    []
  )
  assert.equal(
    boundaryViolations('src/main/window.ts', 'import code from "../renderer/view.ts?asset"').length,
    1
  )
  const policy = {
    forbiddenCoreContractPattern: /^Workbench/u,
    main: { noSafeStorage: true, noKernelFacade: true },
  }
  const source = [
    '// require("@renderer/fake") safeStorage',
    'const example="new KernelModuleHost()"',
    'import "@velaros-ai/velaros/renderer"',
    'import "./inside/../renderer/local"',
    'import "../renderer/direct"',
    'export * from "@renderer/export"',
    'import main = require("@renderer/legacy")',
    'const load=import(`@renderer/dynamic`)',
    'type T=import("@renderer/types").T',
    'require("@velaros-ai/engineering/tests")',
    'import type {WorkbenchFoo as Alias} from "@velaros-ai/velaros/core"',
    'electron.safeStorage',
  ].join('\n')
  const issues = boundaryViolations('src/main/example.ts', source, policy)
  assert.deepEqual(
    issues.map((issue) => Number(issue.match(/:(\d+) /u)[1])),
    [5, 6, 7, 8, 9, 10, 11, 12]
  )
  assert.match(issues[6], /WorkbenchFoo/u)
  const checks = hostBoundaryPlugin({ defineCheck: (x) => x, definePlugin: (x) => x }).checks
  const errors = []
  checks[0].run({
    context: {
      rootDir: process.cwd(),
      files: { collect: () => [resolve('src/shared/a.ts')] },
      cache: { readSource: () => 'import "../main/private"' },
    },
    report: { add: (value) => errors.push(value) },
  })
  assert.match(errors[0], /src\/shared\/a.ts:1/u)
})
test('partitions use local compiler, preserve failure status and reject unknown selectors', async () => {
  const root = resolve('partitions')
  await mkdir(resolve(root, 'node_modules/typescript/bin'), { recursive: true })
  await writeFile(
    resolve(root, 'node_modules/typescript/bin/tsc'),
    "require('node:fs').appendFileSync('log',process.argv[3]);process.exit(process.argv[3]==='b'?3:0)"
  )
  const parts = [
    { name: 'a', group: 'node', config: 'a' },
    { name: 'b', group: 'web', config: 'b' },
  ]
  assert.equal(runTypecheckPartitions(root, parts, ['--', '--group', 'web']), 3)
  assert.equal(runTypecheckPartitions(root, parts, ['--partition', 'a']), 0)
  assert.equal(await readFile(resolve(root, 'log'), 'utf8'), 'ba')
  assert.throws(() => runTypecheckPartitions(root, parts, ['--group', 'missing']))
  assert.throws(() => runTypecheckPartitions(root, parts, ['--partition', 'a', '--partition', 'a']))
})
test('isolation has deterministic discovery and ordered results under bounded parallelism', async () => {
  await mkdir('suite/z', { recursive: true })
  for (const file of ['a.test.ts', 'z/b.test.mjs', 'skip.ts']) await writeFile('suite/' + file, '')
  assert.deepEqual(await discoverTestFiles(resolve('suite')), [
    resolve('suite/a.test.ts'),
    resolve('suite/z/b.test.mjs'),
  ])
  let live = 0,
    peak = 0
  const items = [6, 1, 5, 3, 2, 4]
  assert.deepEqual(
    await runWithConcurrency(items, 16, async (value) => {
      peak = Math.max(peak, ++live)
      await delay(value)
      live--
      return value
    }),
    items
  )
  assert.equal(peak, 4)
})
test('quality gate propagates failures, cancellation and inherited deadlines', async () => {
  const deadline = Date.now() + 5000,
    results = []
  assert.equal(qualityDeadline(6000, String(deadline)), deadline)
  const run = createQualityRunner({ cwd: process.cwd(), results, deadline })
  assert.equal(await run('failed', process.execPath, ['-e', 'process.exit(5)']), false)
  assert.equal(results[0].exitCode, 5)
  const controller = new AbortController()
  const pending = runQualityProcess(process.execPath, ['-e', 'setInterval(()=>{},2000)'], {
    deadline,
    signal: controller.signal,
  })
  controller.abort()
  assert.equal((await pending).timedOut, true)
  assert.equal((await runQualityProcess('missing', [], { deadline: 1 })).timedOut, true)
})
