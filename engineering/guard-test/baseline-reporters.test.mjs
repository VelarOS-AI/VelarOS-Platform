import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { defineCheck, runArchGuard, writeBaselineFile } from '@velaros-ai/engineering/guard'
import { forbidUselessConditional } from '@velaros-ai/engineering/guard/checks/code-style'
import { jsonReporter, sarifReporter } from '@velaros-ai/engineering/guard/reporters'

test('writes a baseline that suppresses the same stable violation', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'arch-guard-baseline-'))
  const baselinePath = join(rootDir, '.arch-guard', 'baseline.json')
  const check = defineCheck({
    id: 'test/baseline',
    title: 'Baseline contract',
    description: 'Stable violations can be adopted incrementally.',
    verifies: ['Existing debt can be snapshotted without disabling the check.'],
    run({ report }) {
      report.add({ ruleId: 'legacy', file: 'src/legacy.ts', message: 'Legacy boundary.' })
    },
  })
  const config = { rootDir, plugins: [], checks: [check] }

  const first = await runArchGuard({ config, reporters: [], ignoreBaseline: true })
  assert.equal(first.exitCode, 1)
  writeBaselineFile(baselinePath, first.aggregate.allViolations)

  const second = await runArchGuard({ config, reporters: [] })
  assert.equal(second.exitCode, 0)
  assert.equal(second.aggregate.allViolations.length, 0)
})

test('emits machine-readable JSON and SARIF reports', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'arch-guard-reporters-'))
  const check = defineCheck({
    id: 'test/reporter',
    title: 'Reporter contract',
    description: 'Violations are available to automation.',
    verifies: ['JSON and SARIF preserve the check identity.'],
    run({ report }) {
      report.add({ ruleId: 'failure', file: 'src/file.ts', line: 3, message: 'Broken.' })
    },
  })
  const config = { rootDir, plugins: [], checks: [check] }

  await runArchGuard({
    config,
    reporters: [
      jsonReporter({ out: 'reports/result.json' }),
      sarifReporter({ out: 'reports/result.sarif', toolVersion: 'test' }),
    ],
    ignoreBaseline: true,
  })

  const json = JSON.parse(readFileSync(join(rootDir, 'reports/result.json'), 'utf8'))
  const sarif = JSON.parse(readFileSync(join(rootDir, 'reports/result.sarif'), 'utf8'))
  assert.equal(json.reports[0].checkId, 'test/reporter')
  assert.equal(sarif.runs[0].tool.driver.name, 'arch-guard')
  assert.equal(sarif.runs[0].results[0].ruleId, 'test/reporter/failure')
})

test('accepts an English reason in a traceable inline suppression', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'arch-guard-suppression-'))
  writeFileSync(
    join(rootDir, 'sample.ts'),
    '// @arch-guard:suspend test/suppressed Reason: compatibility path tracked in issue 123.\nlegacyCall()\n',
    'utf8'
  )
  const check = defineCheck({
    id: 'test/suppressed',
    title: 'Suppression contract',
    description: 'Traceable suppressions can cover a local violation.',
    verifies: ['English Reason markers are supported.'],
    run({ report }) {
      report.add({ ruleId: 'legacy', file: 'sample.ts', line: 2, message: 'Legacy call.' })
    },
  })

  const result = await runArchGuard({
    config: { rootDir, plugins: [], checks: [check] },
    reporters: [],
    ignoreBaseline: true,
  })

  assert.equal(result.exitCode, 0)
  assert.equal(result.aggregate.allViolations.length, 0)
})

function suppressionProject(context, source) {
  const rootDir = mkdtempSync(join(tmpdir(), 'arch-guard-real-comments-'))
  context.after(() => rmSync(rootDir, { recursive: true, force: true }))
  const file = join(rootDir, 'sample.tsx')
  writeFileSync(file, source)
  return {
    file,
    options: {
      config: {
        rootDir,
        plugins: [],
        checks: [forbidUselessConditional],
        rules: { [forbidUselessConditional.id]: { severity: 'error' } },
      },
      reporters: [],
      ignoreBaseline: true,
      logLevel: 'error',
    },
  }
}

const BooleanConversion = 'export const convert = (value: boolean) => value ? true : false'
const MarkerReason = 'This marker belongs to a controlled behavior fixture.'

test('literal suppression markers cannot hide real diagnostics or prevent autofix', async (context) => {
  const marker = `@arch-guard:suspend-file rule:ternary-to-boolean Reason: ${MarkerReason}`
  const literals = [
    ['quoted line marker', `export const marker = ${JSON.stringify(`// ${marker}`)}`],
    ['quoted block marker', `export const marker = ${JSON.stringify(`/* ${marker} */`)}`],
    ['template text', `export const marker = \`// ${marker}\``],
    ['template suffix', `export const marker = \`start \${42} // ${marker}\``],
    ['regular expression', `export const marker = /[//] ${marker}/`],
    ['JSX text', `export const marker = <p>// ${marker}</p>`],
  ]
  for (const [name, literal] of literals) {
    await context.test(name, async (child) => {
      const fixture = suppressionProject(child, `${literal}\n${BooleanConversion}\n`)
      const reported = await runArchGuard(fixture.options)
      assert.equal(reported.exitCode, 1)
      assert.equal(reported.aggregate.allViolations.length, 1)
      assert.equal(reported.aggregate.allViolations[0].line, 2)
      const fixed = await runArchGuard({ ...fixture.options, fix: true })
      assert.equal(fixed.exitCode, 0)
      assert.equal(fixed.aggregate.allViolations.length, 0)
      assert.equal(
        readFileSync(fixture.file, 'utf8'),
        `${literal}\nexport const convert = (value: boolean) => !!value\n`
      )
    })
  }
})

test('real single-line comments including template interpolation comments still suppress fixes', async (context) => {
  const marker = `@arch-guard:suspend rule:ternary-to-boolean Reason: ${MarkerReason}`
  const comments = [
    ['line comment', `// ${marker}`],
    ['single-line block', `/* ${marker} */`],
    ['trailing comment', `export const marker = 42 // ${marker}`],
    ['interpolation comment', `export const marker = \`start \${\n// ${marker}\n42\n} suffix\``],
  ]
  for (const [name, comment] of comments) {
    await context.test(name, async (child) => {
      const original = `${comment}\n${BooleanConversion}\n`
      const fixture = suppressionProject(child, original)
      const result = await runArchGuard({ ...fixture.options, fix: true })
      assert.equal(result.exitCode, 0)
      assert.equal(result.aggregate.allViolations.length, 0)
      assert.equal(readFileSync(fixture.file, 'utf8'), original)
    })
  }
})

test('suppression preserves physical line limits reasons wildcard and rule scope', async (context) => {
  const cases = [
    {
      name: 'line marker includes the thirty-sixth line',
      markerLine: 1,
      violationLine: 36,
      suppressed: true,
    },
    {
      name: 'line marker excludes the thirty-seventh line',
      markerLine: 1,
      violationLine: 37,
      suppressed: false,
    },
    {
      name: 'file marker on line120',
      markerLine: 120,
      violationLine: 130,
      fileScope: true,
      suppressed: true,
    },
    {
      name: 'file marker after line120',
      markerLine: 121,
      violationLine: 130,
      fileScope: true,
      suppressed: false,
    },
    {
      name: 'following comment cannot suppress an earlier violation',
      markerLine: 2,
      violationLine: 1,
      suppressed: false,
    },
    { name: 'seven-character reason', reason: '1234567', suppressed: false },
    { name: 'eight-character reason', reason: '12345678', suppressed: true },
    { name: 'short wildcard reason', scope: '*', reason: 'x'.repeat(23), suppressed: false },
    { name: 'valid wildcard reason', scope: '*', reason: 'x'.repeat(24), suppressed: true },
    { name: 'file wildcard remains forbidden', scope: '*', fileScope: true, suppressed: false },
    { name: 'unrelated rule remains visible', scope: 'test/unrelated', suppressed: false },
  ]
  for (const entry of cases) {
    await context.test(entry.name, async (child) => {
      const markerLine = entry.markerLine ?? 1
      const violationLine = entry.violationLine ?? 2
      const token = entry.fileScope ? '@arch-guard:suspend-file' : '@arch-guard:suspend'
      const scope = entry.scope ?? forbidUselessConditional.id
      const lines = Array(Math.max(markerLine, violationLine)).fill('')
      lines[markerLine - 1] = `// ${token} ${scope} Reason: ${entry.reason ?? MarkerReason}`
      lines[violationLine - 1] = BooleanConversion
      const fixture = suppressionProject(child, `${lines.join('\r\n')}\r\n`)
      const result = await runArchGuard(fixture.options)
      assert.equal(result.exitCode, entry.suppressed ? 0 : 1)
      assert.equal(result.aggregate.allViolations.length, entry.suppressed ? 0 : 1)
      assert.equal(readFileSync(fixture.file, 'utf8'), `${lines.join('\r\n')}\r\n`)
    })
  }
})

test('a real suppression cannot waive a failed check or enable autofix after failure', async (context) => {
  const original = `// @arch-guard:suspend-file test/failed Reason: ${MarkerReason}\n${BooleanConversion}\n`
  const fixture = suppressionProject(context, original)
  const failed = defineCheck({
    id: 'test/failed',
    title: 'Controlled execution failure',
    description: 'The real engine must retain an execution failure outside suppressed violations.',
    verifies: ['A source marker cannot make an incomplete check successful.'],
    run({ report }) {
      report.add({
        ruleId: 'before-failure',
        file: 'sample.tsx',
        line: 2,
        message: 'Suppressed diagnostic.',
      })
      throw new Error('controlled execution failure')
    },
  })
  const result = await runArchGuard({
    ...fixture.options,
    config: { ...fixture.options.config, checks: [forbidUselessConditional, failed] },
    fix: true,
  })
  assert.equal(result.exitCode, 2)
  assert.deepEqual(result.aggregate.executionErrors, [
    { checkId: 'test/failed', message: 'controlled execution failure' },
  ])
  assert.equal(result.aggregate.allViolations.length, 1)
  assert.equal(result.aggregate.allViolations[0].checkId, forbidUselessConditional.id)
  assert.equal(readFileSync(fixture.file, 'utf8'), original)
})
