import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

import {
  checkMarkdownLinks,
  markdownSections,
  markdownTargets,
} from '../quality/markdown-links.mjs'
import { GovernedModules } from './governed-modules.mjs'

const root = resolve(import.meta.dirname, '../..')
const indexFile = 'docs/architecture/modules.md'
const designLink = /^docs\/architecture\/[a-z0-9]+(?:-[a-z0-9]+)*\.md#[a-z0-9]+(?:-[a-z0-9]+)*$/u
const intro =
  '# 模块设计索引\n\n由模块登记生成。更新设计入口后运行 \x60bun run generate:docs-index\x60。\n\n'
const indexHeader =
  '| 模块 | 现行设计 | 源码 | 用法 | 不变量及检验器 |\n| --- | --- | --- | --- | --- |\n'

function git(args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' })
}

function read(file) {
  const path = resolve(root, file)
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

function modulePaths(entry) {
  const pkg = 'packages/' + entry.directory
  const unit = entry.unit ? (entry.root ?? entry.unit) : ''
  return {
    ...entry,
    pkg,
    unitRoot: posix.join(pkg, unit),
    source: posix.join(pkg, unit || 'src'),
    readme: posix.join(pkg, unit, 'README.md'),
    spec: posix.join(pkg, entry.invariants),
    verify: posix.join(pkg, entry.acceptance),
    surface: posix.join(pkg, entry.contract, 'surface.ts'),
  }
}

function link(label, path) {
  return '[' + label + '](' + posix.relative(posix.dirname(indexFile), path) + ')'
}

function renderIndex(modules) {
  return (
    intro +
    indexHeader +
    modules
      .map(
        (entry) =>
          '| \x60' +
          entry.name +
          '\x60 | ' +
          [
            link('设计', entry.design),
            link('源码', entry.source),
            link('README', entry.readme),
            link('不变量', entry.spec) + ' · ' + link('主验收', entry.verify),
          ].join(' | ') +
          ' |'
      )
      .join('\n') +
    '\n'
  )
}

function designSection(entry, load) {
  const [page, anchor] = entry.design.split('#')
  return markdownSections(load(page)).get(anchor)
}

function norm(content = '') {
  return content
    .replace(/<!--[\s\S]*?-->/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
}

/** 比较受影响章节的正文，忽略纯排版和注释。 */
export function designSectionChanged(before, after, anchor) {
  const current = markdownSections(after).get(anchor)
  return Boolean(current && norm(markdownSections(before).get(anchor)) !== norm(current))
}

/** 提取承诺正文，忽略表格空白和仅发生变化的检验器路径。 */
export function invariantPromises(markdown) {
  const rows = [...markdown.matchAll(/^\|\s*(INV-\d+)\s*\|\s*([^|\r\n]+?)\s*\|/gmu)]
  const promises = rows.map((row) => [row[1], norm(row[2])])
  for (const [anchor, section] of markdownSections(markdown)) {
    const id = /^inv-(\d+)(?:-|$)/u.exec(anchor)
    if (!id) continue
    const body = section.split(/\r?\n/u).filter((line) => !/^(?:验证[：:]|检验[：:])/u.test(line))
    promises.push(['INV-' + id[1] + ':section', norm(body.join('\n'))])
  }
  return Object.fromEntries(promises.sort(([a], [b]) => a.localeCompare(b)))
}

/** 从生成 TS 的结构读取模块名、操作、效果和模式，排除文案和排版。 */
export function operationBoundaries(surface) {
  const ast = ts.createSourceFile('surface.ts', surface, ts.ScriptTarget.Latest, true)
  const modules = []
  const property = (node, name) =>
    node.properties.find(
      (item) =>
        ts.isPropertyAssignment(item) &&
        (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name)) &&
        item.name.text === name
    )?.initializer
  function visit(node) {
    if (ts.isObjectLiteralExpression(node)) {
      const specifier = property(node, 'specifier')
      const operations = property(node, 'operations')
      const table = operations && ts.isAsExpression(operations) ? operations.expression : operations
      if (
        specifier &&
        ts.isStringLiteral(specifier) &&
        table &&
        ts.isObjectLiteralExpression(table)
      ) {
        const entries = table.properties
          .filter(ts.isPropertyAssignment)
          .map(({ name, initializer }) => {
            if (!ts.isObjectLiteralExpression(initializer) || !('text' in name)) return []
            const effects = property(initializer, 'effects')
            const modes = property(initializer, 'allowedModes')
            return [
              name.text,
              effects && ts.isStringLiteral(effects) ? effects.text : '',
              modes && ts.isArrayLiteralExpression(modes)
                ? modes.elements
                    .filter(ts.isStringLiteral)
                    .map((mode) => mode.text)
                    .sort()
                    .join(',')
                : '',
            ]
          })
        modules.push([specifier.text, entries.sort()])
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  return modules.sort()
}

/** 从 dist 导出目标把变更归到单元；旧版导出或新增导出分别保留自身所有者。 */
function manifestBoundaries(content, entry, siblings) {
  const exportsMap = JSON.parse(content || '{}').exports ?? {}
  const distRoots = siblings
    .filter((sibling) => sibling.unit)
    .sort((a, b) => b.unit.length - a.unit.length)
  return Object.entries(exportsMap)
    .filter(([subpath, target]) => {
      const targets = JSON.stringify(target)
      const owner =
        distRoots.find(
          (sibling) =>
            subpath === './' + sibling.unit ||
            subpath.startsWith('./' + sibling.unit + '/') ||
            targets.includes('"./dist/' + sibling.unit + '/')
        ) ?? siblings.find((sibling) => !sibling.unit)
      return owner === entry
    })
    .sort(([a], [b]) => a.localeCompare(b))
}

function trackedMarkdown() {
  return new Set(
    git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.md'])
      .split('\0')
      .filter((file) => file && existsSync(resolve(root, file)))
  )
}

function changedPaths(base) {
  const commit = git(['rev-parse', '--verify', '--end-of-options', base + '^{commit}']).trim()
  const diff = git(['diff', '--no-renames', '--name-status', '-z', commit, '--']).split('\0')
  const files = new Map()
  for (let i = 0; i + 1 < diff.length; i += 2) files.set(diff[i + 1], diff[i])
  for (const path of git(['ls-files', '-z', '--others', '--exclude-standard']).split('\0')) {
    if (path) files.set(path, 'A')
  }
  return {
    files,
    before: (file) => (files.get(file) === 'A' ? '' : git(['show', commit + ':' + file])),
  }
}

function readImpact(base, modules) {
  const { files, before } = changedPaths(base)
  const affected = new Map()
  const failures = []
  const add = (entry, reason) => {
    if (!affected.has(entry)) affected.set(entry, new Set())
    affected.get(entry).add(reason)
  }
  const deepFirst = modules.toSorted((a, b) => b.source.length - a.source.length)
  const checkBoundary = (entry, reason) => {
    add(entry, reason)
    const [page, anchor] = entry.design.split('#')
    if (!files.has(page) || !designSectionChanged(before(page), read(page), anchor)) {
      failures.push(entry.name + '：' + reason + '发生变化，请同步指定设计章节 ' + entry.design)
    }
  }
  for (const [file] of files) {
    if (file.startsWith('packages/') && !file.endsWith('.md') && !file.endsWith('/package.json')) {
      const owner = deepFirst.find((entry) => file.startsWith(entry.unitRoot + '/'))
      if (owner) add(owner, '实现或验收')
    }
  }
  for (const entry of modules) {
    const manifest = entry.pkg + '/package.json'
    if (files.has(manifest)) {
      const siblings = modules.filter((sibling) => sibling.pkg === entry.pkg)
      if (
        JSON.stringify(manifestBoundaries(before(manifest), entry, siblings)) !==
        JSON.stringify(manifestBoundaries(read(manifest), entry, siblings))
      )
        checkBoundary(entry, '公开入口')
    }
    if (
      files.has(entry.spec) &&
      JSON.stringify(invariantPromises(before(entry.spec))) !==
        JSON.stringify(invariantPromises(read(entry.spec)))
    )
      checkBoundary(entry, '验收承诺')
    if (
      files.has(entry.surface) &&
      JSON.stringify(operationBoundaries(before(entry.surface))) !==
        JSON.stringify(operationBoundaries(read(entry.surface)))
    )
      checkBoundary(entry, '模型操作边界')
  }
  for (const [entry, reasons] of affected) {
    console.info(
      entry.name +
        '（' +
        [...reasons].join('、') +
        '） → ' +
        entry.design +
        '；验收 ' +
        entry.spec +
        ' · ' +
        entry.verify
    )
  }
  return failures
}

function main(args) {
  const modules = GovernedModules.map(modulePaths).sort((a, b) => a.name.localeCompare(b.name))
  if (modules.some((entry) => !designLink.test(entry.design))) {
    console.error(
      '缺少有效的设计登记：' +
        modules
          .filter((entry) => !designLink.test(entry.design))
          .map((entry) => entry.name)
          .join('、')
    )
    process.exitCode = 1
    return
  }
  const index = renderIndex(modules)
  if (args.length === 1 && args[0] === '--write') {
    writeFileSync(resolve(root, indexFile), index)
    console.info('已生成 ' + indexFile)
    return
  }
  if (args.length && (args.length !== 2 || args[0] !== '--base' || !args[1])) {
    console.error('用法：bun run check:docs [--base <git-ref>]')
    process.exitCode = 1
    return
  }
  const failures = []
  const designs = new Set()
  if (read(indexFile) !== index) failures.push(indexFile + ' 需要运行 bun run generate:docs-index')
  for (const entry of modules) {
    const [page, anchor] = entry.design.split('#')
    const section = designSection(entry, read)
    if (
      !page.startsWith('docs/architecture/') ||
      !anchor ||
      !section ||
      designs.has(entry.design)
    ) {
      failures.push(entry.name + ' 缺少有效且唯一的设计章节：' + entry.design)
    }
    designs.add(entry.design)
    if (
      section &&
      !markdownTargets(section).some(
        ({ target }) =>
          posix.normalize(posix.join(posix.dirname(page), target.split('#')[0])) === entry.spec
      )
    )
      failures.push(entry.design + ' 必须链接 ' + entry.spec)
  }
  failures.push(...checkMarkdownLinks(root, trackedMarkdown(), { anchors: true }))
  if (args[1]) failures.push(...readImpact(args[1], modules))
  if (failures.length) {
    for (const failure of failures) console.error(failure)
    process.exitCode = 1
  } else console.info('文档架构检查通过（' + modules.length + ' 个治理模块）')
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2))
}
