import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { checkMarkdownLinks, markdownSections } from '../quality/markdown-links.mjs'
import {
  designSectionChanged,
  invariantPromises,
  operationBoundaries,
} from './check-doc-architecture.mjs'

test('仅比较变动所属标题区块，跳过样例标题并区分同名标题', () => {
  const before =
    '# Design\n\n## Runner\n\nstable\n\n~~~md\n## Example\n~~~\n\n## Other\n\nold\n\n## Other\n'
  const after = before.replace('old', 'new')
  const sections = markdownSections(before)
  assert.equal(designSectionChanged(before, after, 'runner'), false)
  assert.equal(designSectionChanged(before, after, 'other'), true)
  assert.equal(
    designSectionChanged(before, before.replace('stable', '<!-- review --> stable'), 'runner'),
    false
  )
  assert.equal(designSectionChanged(before, '', 'runner'), false)
  assert.equal(sections.has('example'), false)
  assert.equal(sections.has('other-1'), true)
})

test('检测删除文件及标题锚点，保留引用式链接且跳过代码围栏', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'velaros-doc-links-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(join(directory, 'design.md'), '# 运行机制\n')
  writeFileSync(
    join(directory, 'index.md'),
    [
      '[运行][design]',
      '[design]: design.md#运行机制',
      '[过时](removed.md)',
      '[旧章](design.md#old)',
      '~~~markdown',
      '[代码](example.md)',
      '~~~',
    ].join('\n')
  )
  assert.deepEqual(checkMarkdownLinks(directory, ['index.md'], { anchors: true }), [
    'index.md:3: broken relative link (removed.md)',
    'index.md:4: broken anchor (design.md#old)',
  ])
})

test('同号的表格与长承诺都保留，核验路径移动不变更承诺', () => {
  const before =
    '| INV-4 | 数据完整 | 测试 | old.ts |\n\n## INV-4 扩展\n\n重启可读。\n\n验证：old.ts'
  const move = before.replaceAll('old.ts', 'new.ts')
  assert.deepEqual(invariantPromises(before), invariantPromises(move))
  assert.notDeepEqual(invariantPromises(before), invariantPromises(move.replace('完整', '部分')))
  assert.notDeepEqual(invariantPromises(before), invariantPromises(move.replace('重启', '仅本次')))
})

test('识别生成面内的操作效果和模式，排除描述和格式变化', () => {
  const before =
    "export const Module = Object.freeze({specifier: 'velaros:project', operations: {read: {summary: 'read', effects: 'none'}, write: {effects: 'write', allowedModes: ['execute']}} as const})"
  assert.deepEqual(operationBoundaries(before), [
    [
      'velaros:project',
      [
        ['read', 'none', ''],
        ['write', 'write', 'execute'],
      ],
    ],
  ])
  assert.deepEqual(
    operationBoundaries(before),
    operationBoundaries(before.replace("'read'", "'new wording'").replaceAll(': {', ':  {'))
  )
  assert.notDeepEqual(
    operationBoundaries(before),
    operationBoundaries(before.replace("'none'", "'write'"))
  )
  assert.notDeepEqual(
    operationBoundaries(before),
    operationBoundaries(before.replace("'execute'", "'observe'"))
  )
  assert.notDeepEqual(
    operationBoundaries(before),
    operationBoundaries(before.replace('read: ', 'view: '))
  )
})
