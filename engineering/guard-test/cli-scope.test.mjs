import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const packageRoot = fileURLToPath(
  new URL('./node_modules/@velaros-ai/engineering/', import.meta.url)
)
const cli = join(packageRoot, 'bin/arch-guard.mjs')
const entry = pathToFileURL(join(packageRoot, 'dist/index.js')).href

function invoke(root, args, env = process.env) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 10_000,
  })
}

function assertStatus(result, expected) {
  assert.equal(result.status, expected, `${result.stdout}\n${result.stderr}\n${result.error ?? ''}`)
}

function put(root, file, content) {
  const path = join(root, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}

/** 检查器真实扫描、报告和修复；测试只替换被检查仓库，不替换 CLI 或执行引擎。 */
function configure(root, options = {}) {
  const config = {
    files: { roots: ['src'], extensions: ['.ts'], ...options.files },
    rootDir: options.rootDir,
    rules: { 'fixture/source': { suppressSections: options.suppressSections ?? [] } },
  }
  put(
    root,
    'arch-guard.config.mjs',
    `
import { readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { defineCheck, defineConfig } from ${JSON.stringify(entry)};
const source = defineCheck({
  id: 'fixture/source', title: 'Source', description: 'Read the selected source files',
  verifies: ['Selected files contain no BAD marker'], defaultSeverity: ${JSON.stringify(options.severity ?? 'error')},
  run({ context, report }) {
    for (const file of context.files.collect(['src'], new Set(['.ts']))) {
      const text = readFileSync(file, 'utf8');
      if (!text.includes('BAD')) continue;
      report.add({ ruleId: 'bad', file: relative(context.rootDir, file).replaceAll('\\\\', '/'),
        message: 'BAD marker', applyFix() { writeFileSync(file, text.replaceAll('BAD', 'GOOD')); } });
    }
    ${options.throws ? "throw new Error('controlled source failure');" : ''}
  }
});
const after = defineCheck({
  id: 'fixture/after', title: 'After', description: 'Runs after the first check',
  verifies: ['Independent checks still execute'], defaultSeverity: 'info',
  run({ report }) { ${options.after ? "report.add({ ruleId: 'observed', message: 'after check executed' });" : ''} }
});
export default defineConfig({ ...${JSON.stringify(config)}, checks: [source, after] });
`
  )
}

function fixture(context, files = { 'src/a.ts': 'BAD\n', 'src/b.ts': 'BAD\n' }, options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'arch guard cli ')))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, content] of Object.entries(files)) put(root, file, content)
  configure(root, options)
  return root
}

function git(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 5_000 })
  assertStatus(result, 0)
  return result.stdout
}

function initializeGit(root) {
  git(root, 'init', '--quiet')
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'add', '.')
  git(
    root,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'fixture'
  )
}

test('boolean flags preserve following positional scopes before and after the file', (context) => {
  const root = fixture(context)
  for (const args of [
    ['--fix', 'src/a.ts'],
    ['src/a.ts', '--fix'],
  ]) {
    put(root, 'src/a.ts', 'BAD\n')
    const result = invoke(root, ['run', ...args, '--no-baseline', '--format', 'json'])
    assertStatus(result, 0)
    assert.equal(readFileSync(join(root, 'src/a.ts'), 'utf8'), 'GOOD\n')
    assert.equal(readFileSync(join(root, 'src/b.ts'), 'utf8'), 'BAD\n')
  }
  for (const args of [['--fix=false'], ['--fix', '--no-fix']]) {
    put(root, 'src/a.ts', 'BAD\n')
    assertStatus(invoke(root, ['run', ...args, 'src/a.ts', '--no-baseline']), 1)
    assert.equal(readFileSync(join(root, 'src/a.ts'), 'utf8'), 'BAD\n')
  }
})

test('invalid option arity fails before loading a writing configuration', (context) => {
  const root = fixture(context)
  put(
    root,
    'arch-guard.config.mjs',
    "import {writeFileSync} from 'node:fs';writeFileSync('CONFIG_LOADED','bad');export default {}"
  )
  for (const args of [
    ['--config'],
    ['--config', '--fix'],
    ['--config='],
    ['--root', '.', '--root', '.'],
    ['--fix=maybe'],
    ['--fix', '--fix'],
    ['--dryrun'],
  ]) {
    assertStatus(invoke(root, ['baseline', 'update', ...args]), 2)
    assert.equal(existsSync(join(root, 'CONFIG_LOADED')), false)
    assert.equal(existsSync(join(root, '.arch-guard/baseline.json')), false)
  }
})

test('repeatable file selections intersect include/exclude and never modify outside bytes or timestamps', (context) => {
  const root = fixture(
    context,
    {
      'src/a.ts': 'BAD\n',
      'src/b.ts': 'BAD\n',
      'src/nested/c.ts': 'BAD\n',
    },
    {
      files: {
        includePatterns: ['src/a.ts', 'src/nested/**'],
        excludePatterns: ['src/nested/c.ts'],
      },
    }
  )
  const untouched = ['src/b.ts', 'src/nested/c.ts'].map((file) => ({
    file,
    stamp: statSync(join(root, file)).mtimeMs,
  }))
  assertStatus(
    invoke(root, [
      'run',
      '--fix',
      '--file',
      'src/a.ts',
      '--file',
      'src/b.ts',
      '--file',
      'src/nested',
      '--no-baseline',
    ]),
    0
  )
  assert.equal(readFileSync(join(root, 'src/a.ts'), 'utf8'), 'GOOD\n')
  for (const { file, stamp } of untouched) {
    assert.equal(readFileSync(join(root, file), 'utf8'), 'BAD\n')
    assert.equal(statSync(join(root, file)).mtimeMs, stamp)
  }
})

test('file, directory and glob scopes use the same intersection with configured includes', (context) => {
  const root = fixture(
    context,
    { 'src/a.ts': 'BAD', 'src/nested/b.ts': 'BAD' },
    {
      files: { includePatterns: ['src/a.ts'] },
    }
  )
  for (const selected of ['src/nested/b.ts', 'src/nested', 'src/nested/**']) {
    const result = invoke(root, ['verify', '--file', selected, '--json', '--no-baseline'])
    assertStatus(result, 0)
    assert.equal(JSON.parse(result.stdout).summary.totalViolations, 0)
  }
  const result = invoke(root, ['verify', '--file', 'src/**', '--json', '--no-baseline'])
  assertStatus(result, 1)
  assert.equal(JSON.parse(result.stdout).summary.errors, 1)
})

test('explicit empty configuration roots remain empty under a CLI file selection', (context) => {
  const root = fixture(context, undefined, { files: { roots: [] } })
  const result = invoke(root, [
    'run',
    '--fix',
    '--file',
    'src/a.ts',
    '--format',
    'json',
    '--no-baseline',
  ])
  assertStatus(result, 0)
  assert.equal(JSON.parse(result.stdout).summary.totalViolations, 0)
  assert.equal(readFileSync(join(root, 'src/a.ts'), 'utf8'), 'BAD\n')
})

test('scoped baseline updates preserve entries outside the configured intersection', (context) => {
  const root = fixture(context)
  assertStatus(invoke(root, ['baseline', 'update']), 0)
  const baseline = join(root, '.arch-guard/baseline.json')
  const original = JSON.parse(readFileSync(baseline, 'utf8'))
  const outside = original.entries.find((entry) => entry.file === 'src/b.ts')
  assert.ok(outside)
  configure(root, { files: { includePatterns: ['src/a.ts'] } })
  put(root, 'src/a.ts', 'GOOD\n')
  assertStatus(invoke(root, ['baseline', 'update', '--file', 'src']), 0)
  assert.deepEqual(JSON.parse(readFileSync(baseline, 'utf8')).entries, [outside])
})

test('changed flags retain positional files and Git NUL paths including spaces and Chinese', (context) => {
  const root = fixture(context, { 'src/a.ts': 'GOOD', 'src/空 格.ts': 'GOOD' })
  initializeGit(root)
  put(root, 'src/a.ts', 'BAD')
  put(root, 'src/空 格.ts', 'BAD')
  const result = invoke(root, ['verify', '--changed', 'src/a.ts', '--json', '--no-baseline'])
  assertStatus(result, 1)
  assert.equal(JSON.parse(result.stdout).summary.errors, 2)
  git(root, 'add', 'src/空 格.ts')
  const staged = invoke(root, ['verify', '--staged', '--json', '--no-baseline'])
  assertStatus(staged, 1)
  assert.equal(JSON.parse(staged.stdout).summary.errors, 1)
})

test('a valid empty Git selection is reported and a Markdown-only selection never freezes unrelated source', (context) => {
  const root = fixture(context)
  initializeGit(root)
  const empty = invoke(root, ['verify', '--changed', '--json', '--no-baseline'])
  assertStatus(empty, 0)
  assert.match(JSON.parse(empty.stdout).emptyFileScope, /0 scannable files/)
  put(root, 'notes.md', 'changed')
  assertStatus(invoke(root, ['baseline', 'update', '--changed']), 0)
  assert.equal(existsSync(join(root, '.arch-guard/baseline.json')), false)
})

test('Git changes are relative to an explicit project root inside a larger repository', (context) => {
  const root = fixture(
    context,
    { 'workspace/src/a.ts': 'GOOD', 'src/b.ts': 'GOOD' },
    { rootDir: 'workspace' }
  )
  initializeGit(root)
  put(root, 'workspace/src/a.ts', 'BAD')
  put(root, 'src/b.ts', 'BAD')
  mkdirSync(join(root, 'caller'))
  const result = invoke(join(root, 'caller'), [
    'verify',
    '--config',
    '../arch-guard.config.mjs',
    '--changed',
    '--base',
    'HEAD',
    '--json',
    '--no-baseline',
  ])
  assertStatus(result, 1)
  assert.equal(JSON.parse(result.stdout).summary.errors, 1)
})

test('invalid Git base, non-repository and missing Git fail without rewriting the baseline', (context) => {
  const root = fixture(context)
  assertStatus(invoke(root, ['baseline', 'update']), 0)
  const path = join(root, '.arch-guard/baseline.json')
  const content = readFileSync(path, 'utf8')
  const stamp = statSync(path).mtimeMs
  const outsideGit = invoke(root, ['baseline', 'update', '--changed'])
  assertStatus(outsideGit, 2)
  assert.match(outsideGit.stderr, /git .*failed/)
  initializeGit(root)
  const invalidBase = invoke(root, [
    'baseline',
    'update',
    '--changed',
    '--base',
    'missing-fixture-ref',
  ])
  assertStatus(invalidBase, 2)
  assert.match(invalidBase.stderr, /git .*missing-fixture-ref.*failed/)
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path')
  )
  env.PATH = ''
  const missing = invoke(root, ['baseline', 'update', '--changed'], env)
  assertStatus(missing, 2)
  assert.match(missing.stderr, /git .*failed/)
  assert.equal(readFileSync(path, 'utf8'), content)
  assert.equal(statSync(path).mtimeMs, stamp)
})

test('warning checks still execute but thrown errors cannot be suppressed, fixed or frozen', (context) => {
  const root = fixture(context, undefined, { severity: 'warning', after: true })
  const complete = invoke(root, ['verify', '--json', '--no-baseline'])
  assertStatus(complete, 0)
  assert.equal(JSON.parse(complete.stdout).summary.warnings, 2)
  assertStatus(invoke(root, ['baseline', 'update']), 0)
  const path = join(root, '.arch-guard/baseline.json')
  const content = readFileSync(path, 'utf8')
  const stamp = statSync(path).mtimeMs
  configure(root, {
    severity: 'warning',
    after: true,
    throws: true,
    suppressSections: ['Internal error'],
  })
  const incomplete = invoke(root, ['verify', '--fix', '--json'])
  assertStatus(incomplete, 2)
  const report = JSON.parse(incomplete.stdout)
  assert.equal(report.ok, false)
  assert.deepEqual(report.executionErrors, [
    { checkId: 'fixture/source', message: 'controlled source failure' },
  ])
  assert.equal(report.summary.totalChecks, 2)
  assert.equal(readFileSync(join(root, 'src/a.ts'), 'utf8'), 'BAD\n')
  const uncovered = invoke(root, ['run', '--fix', '--no-baseline', '--format', 'json'])
  assertStatus(uncovered, 2)
  assert.equal(JSON.parse(uncovered.stdout).summary.warnings, 2)
  assert.equal(
    JSON.parse(uncovered.stdout).reports[1].sections[0].violations[0].message,
    'after check executed'
  )
  for (const args of [
    ['baseline', 'update'],
    ['baseline', 'prune', '--force'],
    ['baseline', 'check'],
  ]) {
    assertStatus(invoke(root, args), 2)
    assert.equal(readFileSync(path, 'utf8'), content)
    assert.equal(statSync(path).mtimeMs, stamp)
  }
  const sarif = invoke(root, ['run', '--format', 'sarif', '--no-baseline'])
  assertStatus(sarif, 2)
  assert.equal(JSON.parse(sarif.stdout).runs[0].invocations[0].executionSuccessful, false)
})

test('an info-level check that fails before reporting still exits as incomplete', (context) => {
  const root = fixture(context, { 'src/a.ts': 'GOOD' }, { severity: 'info', throws: true })
  const result = invoke(root, ['verify', '--json', '--no-baseline'])
  assertStatus(result, 2)
  assert.equal(JSON.parse(result.stdout).summary.totalViolations, 0)
  assert.equal(JSON.parse(result.stdout).executionErrors[0].checkId, 'fixture/source')
})

test('scan IO failures fail run, update and prune without rewriting the baseline', (context) => {
  const root = fixture(context, { 'src/blocked/a.ts': 'BAD', 'src/readable.ts': 'BAD' })
  const plugin = pathToFileURL(join(packageRoot, 'dist/plugin.js')).href
  put(
    root,
    'arch-guard.config.mjs',
    `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { relative, resolve, sep } from 'node:path';
import { defineCheck, defineConfig } from ${JSON.stringify(entry)};
import { collectFiles } from ${JSON.stringify(plugin)};
const root = ${JSON.stringify(root)};
const failure = process.env.ARCH_GUARD_FIXTURE_SCAN_FAILURE;
if (failure) {
  const [operation, code] = failure.split(':');
  const target = resolve(root, operation === 'readdirSync' ? 'src/blocked' : 'src/blocked/a.ts');
  const original = fs[operation];
  fs[operation] = (path, ...args) => {
    if (String(path) === target) {
      throw Object.assign(new Error(code + ': ' + operation + " '" + target + "'"), { code });
    }
    return original(path, ...args);
  };
  syncBuiltinESMExports();
}
const extensions = new Set(['.ts']);
const collectors = [
  ['fixture/context', (context) => context.files.collect(['src', 'missing'], extensions)],
  ['fixture/utility', () => [
    ...collectFiles(resolve(root, 'src'), extensions),
    ...collectFiles(resolve(root, 'missing'), extensions),
  ]],
];
const checks = collectors.map(([id, collect]) => defineCheck({
  id, title: id, description: 'Scan the actual fixture tree', verifies: ['BAD markers are reported'],
  run({ context, report }) {
    for (const file of collect(context)) {
      if (!fs.readFileSync(file, 'utf8').includes('BAD')) continue;
      report.add({ ruleId: 'bad', file: relative(root, file).split(sep).join('/'), message: 'BAD marker' });
    }
  },
}));
checks.push(defineCheck({
  id: 'fixture/visible', title: 'Readable marker', description: 'A completed independent check',
  verifies: ['The readable marker still matches its baseline entry'],
  run({ report }) {
    if (fs.readFileSync(resolve(root, 'src/readable.ts'), 'utf8').includes('BAD')) {
      report.add({ ruleId: 'visible', file: 'src/readable.ts', message: 'Readable marker' });
    }
  },
}));
export default defineConfig({ files: { roots: ['src', 'missing'], extensions: ['.ts'] }, checks });
`
  )
  const env = { ...process.env, ARCH_GUARD_FIXTURE_SCAN_FAILURE: '' }
  assertStatus(invoke(root, ['baseline', 'update'], env), 0)
  const baseline = join(root, '.arch-guard/baseline.json')
  const content = readFileSync(baseline, 'utf8')
  const stamp = statSync(baseline).mtimeMs
  assert.equal(JSON.parse(content).entries.length, 5)

  for (const [operation, code] of [
    ['readdirSync', 'EACCES'],
    ['statSync', 'EIO'],
  ]) {
    const failureEnv = { ...env, ARCH_GUARD_FIXTURE_SCAN_FAILURE: `${operation}:${code}` }
    const target = join(root, operation === 'readdirSync' ? 'src/blocked' : 'src/blocked/a.ts')
    const message = `${code}: ${operation} '${target}'`
    const run = invoke(root, ['run', '--format', 'json'], failureEnv)
    assertStatus(run, 2)
    assert.deepEqual(JSON.parse(run.stdout).executionErrors, [
      { checkId: 'fixture/context', message },
      { checkId: 'fixture/utility', message },
    ])
    assert.equal(readFileSync(baseline, 'utf8'), content)
    assert.equal(statSync(baseline).mtimeMs, stamp)
    for (const action of ['update', 'prune']) {
      const result = invoke(root, ['baseline', action], failureEnv)
      assertStatus(result, 2)
      assert.ok((result.stdout + result.stderr).includes(message))
      assert.equal(readFileSync(baseline, 'utf8'), content)
      assert.equal(statSync(baseline).mtimeMs, stamp)
    }
  }
})

test('configuration-relative roots and CLI-relative overrides resolve from their actual owners', (context) => {
  const root = fixture(context, {}, { rootDir: 'workspace' })
  put(root, 'workspace/src/a.ts', 'BAD')
  put(root, 'alternate/src/a.ts', 'GOOD')
  mkdirSync(join(root, 'caller'))
  const owned = invoke(join(root, 'caller'), [
    'verify',
    '--config',
    '../arch-guard.config.mjs',
    '--json',
    '--no-baseline',
  ])
  assertStatus(owned, 1)
  assert.equal(JSON.parse(owned.stdout).summary.errors, 1)
  const overridden = invoke(join(root, 'caller'), [
    'verify',
    '--config',
    '../arch-guard.config.mjs',
    '--root',
    '../alternate',
    '--json',
    '--no-baseline',
  ])
  assertStatus(overridden, 0)
  assert.equal(JSON.parse(overridden.stdout).summary.errors, 0)
})
