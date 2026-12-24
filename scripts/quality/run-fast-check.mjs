#!/usr/bin/env node
// 在五分钟内聚合默认质量门并报告全部失败。
import { qualityDeadline, createQualityRunner } from '../../engineering/lib/quality.mjs'
import { performance } from 'node:perf_hooks'

const root = new URL('../../', import.meta.url)
const deadlineMs = 290_000
const started = performance.now()
const deadline = qualityDeadline(deadlineMs)
const controller = new AbortController()
const stop = () => controller.abort()
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
const results = []
const skipped = []
const execute = createQualityRunner({ cwd: root, deadline, results, signal: controller.signal })

async function run(name, command, args) {
  if (Date.now() >= deadline || controller.signal.aborted) {
    skipped.push(name)
    return false
  }
  return execute(name, command, args)
}

const bun = process.platform === 'win32' ? 'bun.exe' : 'bun'
const node = process.execPath

// 这些检查互补且便宜；继续执行可在一次本地运行里汇总格式、静态和声明错误。
await run('documentation tests', bun, ['run', 'test:docs'])
await run('documentation', bun, ['run', 'check:docs'])
await run('format', bun, ['run', 'check:format'])
await run('lint', bun, ['run', 'lint'])
await run('code style', bun, ['run', 'check:code-style'])
await run('Kernel architecture', bun, ['run', 'check:kernel-arch'])
await run('lockfile', bun, ['run', 'check:lockfile-consistency'])
await run('project architecture', bun, ['run', 'check:project-arch'])
await run('generated platform', bun, ['run', 'check:platform-generation'])
await run('generated prompts', bun, ['run', 'check:prompts'])
await run('package catalog', bun, ['run', 'check:package-catalog'])
await run('release contracts', bun, ['run', 'check:release-source'])
const built = await run('build', bun, ['run', 'build'])

if (built) {
  // 包入口解析 dist 声明；干净 checkout 必须先构建，再检查跨包类型。
  await run('typecheck', bun, ['run', 'typecheck'])
  await run('model protocol and automatic cache', bun, ['test', './packages/model'])
  const pattern = [
    'historical user images remain',
    'user-only image input remains',
    'INV-52 current constraints',
    'task projection: lossless',
    'task projection: SQLite',
    '编辑提示提供唯一提交入口',
    'Node 验收说明按实际改动',
    'Platform 工作树深度',
    'base instructions stay small',
    'Node hints expose only',
    'runtime delivers native output',
    'real Node requests keep an append-only prefix',
    'package environment assembly forwards live observation support',
  ].join('|')
  await run('core runtime behavior', node, [
    '--test',
    '--test-name-pattern',
    pattern,
    'packages/velaros/act/runtime/test/context-index.test.mjs',
    'packages/velaros/act/runtime/test/context-memory.test.mjs',
    'packages/velaros/act/runtime/test/foundation-context.test.mjs',
    'packages/velaros/act/runtime/test/host-instructions.test.mjs',
    'packages/velaros/act/runtime/test/node-runtime.test.mjs',
    'packages/velaros/act/runtime/test/text-runtime.test.mjs',
  ])
  await run('project commit, recovery, and execution drain', bun, [
    'test',
    './packages/velaros/project/test/commit.test.ts',
    './packages/velaros/execution/test/local/foreground-drain.test.ts',
    './packages/script/test/project-commit-client.test.ts',
  ])
  await run('session coordination and visible browser capture', bun, [
    'test',
    './packages/velaros/sessions/spec/acceptance.test.ts',
    './packages/velaros/sessions/test/template.test.ts',
    './packages/velaros/browser/test/runtime/capture-freeze.test.mjs',
  ])
} else skipped.push('typecheck（构建失败）', 'core runtime behavior（构建失败）')

process.removeListener('SIGINT', stop)
process.removeListener('SIGTERM', stop)
const failures = results.filter((result) => result.exitCode !== 0 || result.timedOut)
const durationMs = Math.round(performance.now() - started)
if (skipped.length) console.error(`跳过：${skipped.join('；')}`)
if (failures.length || skipped.length) {
  console.error(
    `快速门禁失败：${failures.length} 项失败，${skipped.length} 项跳过，${durationMs}ms`
  )
  process.exitCode = 1
} else console.info(`✓ 快速门禁全部通过（${durationMs}ms，预算 ${deadlineMs}ms）`)
