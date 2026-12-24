import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repositoryRoot = fileURLToPath(
  new URL('./node_modules/@velaros-ai/engineering/', import.meta.url)
)
const cli = join(repositoryRoot, 'bin', 'arch-guard.mjs')

function runCli(cwd, ...args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' })
}

test('init creates a runnable config and refuses to overwrite it', (context) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'arch-guard-init-'))
  context.after(() => rmSync(rootDir, { recursive: true, force: true }))
  mkdirSync(join(rootDir, 'node_modules/@velaros-ai'), { recursive: true })
  symlinkSync(repositoryRoot, join(rootDir, 'node_modules/@velaros-ai/engineering'), 'junction')
  writeFileSync(join(rootDir, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  const first = runCli(rootDir, 'init')
  assert.equal(first.status, 0, first.stderr)
  assert.equal(existsSync(join(rootDir, 'arch-guard.config.mjs')), true)
  assert.match(readFileSync(join(rootDir, 'arch-guard.config.mjs'), 'utf8'), /defineConfig/)

  const doctor = runCli(rootDir, 'doctor')
  assert.equal(doctor.status, 0, `${doctor.stdout}${doctor.stderr}`)
  const run = runCli(rootDir, 'run', '--no-baseline')
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`)

  const second = runCli(rootDir, 'init')
  assert.equal(second.status, 1)
  assert.match(second.stderr, /refusing to overwrite/)
})

test('a mistyped --dry-run is rejected, not silently ignored', (context) => {
  // --dry-run 的拼写错误必须在命令有机会写入之前明确拒绝。
  const rootDir = mkdtempSync(join(tmpdir(), 'arch-guard-argv-'))
  context.after(() => rmSync(rootDir, { recursive: true, force: true }))
  const typo = runCli(rootDir, 'baseline', 'update', '--dryrun')
  assert.equal(typo.status, 2, `${typo.stdout}${typo.stderr}`)
  assert.match(typo.stderr, /unknown option `--dryrun`\. Did you mean `--dry-run`\?/)
  assert.equal(existsSync(join(rootDir, '.arch-guard', 'baseline.json')), false)

  const unrelated = runCli(rootDir, 'run', '--totally-made-up')
  assert.equal(unrelated.status, 2)
  assert.match(unrelated.stderr, /unknown option `--totally-made-up`\./)
  assert.doesNotMatch(unrelated.stderr, /Did you mean/)
})

test('every flag the consumers actually pass is still accepted', (context) => {
  // 真实消费选项都必须出现在参数基数表，避免消费脚本被误拒绝。
  const rootDir = mkdtempSync(join(tmpdir(), 'arch-guard-argv-ok-'))
  context.after(() => rmSync(rootDir, { recursive: true, force: true }))
  for (const args of [
    ['init', '--quiet'],
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'fixture',
    ],
  ]) {
    const result = spawnSync('git', args, { cwd: rootDir, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  }
  for (const args of [
    ['run', '--changed', '--no-baseline'],
    ['run', '--file', 'src', '--format', 'json', '--out', 'report.json'],
    ['run', '--no-fix', '--no-warn-stale-baseline', '--baseline-path', '.arch-guard/b.json'],
    ['verify', '--json'],
    ['verify', '--fail-on-stale', '--tag', 'code-style'],
    ['verify', '--changed', '--base', 'HEAD'],
    ['list', '--by-tag'],
    ['list', '--ids-only'],
    ['baseline', 'update', '--dry-run', '--only', 'nothing/here'],
    ['baseline', 'prune', '--force', '--dry-run'],
    ['baseline', 'check', '--staged'],
  ]) {
    // 这里只判「选项被认识」这一关（后面因为 tmpdir 里没有可解析的配置而失败是另一回事）。
    const result = runCli(rootDir, ...args)
    assert.doesNotMatch(
      result.stderr,
      /unknown option/,
      `\`arch-guard ${args.join(' ')}\` must not be rejected:\n${result.stderr}`
    )
  }
})

test('help documents the supported workflow', () => {
  const result = runCli(repositoryRoot, 'help')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /init\s+Create a safe starter/)
  assert.match(result.stdout, /baseline update\s+Re-freeze violations/)
  assert.match(result.stdout, /baseline prune\s+Retire baseline entries/)
  assert.match(result.stdout, /--changed/)
  assert.match(result.stdout, /Read-only commands never write the baseline/)
  assert.match(result.stdout, /`--skip` does not narrow the scope/)
  assert.match(result.stdout, /Unknown long options are rejected/)
})
