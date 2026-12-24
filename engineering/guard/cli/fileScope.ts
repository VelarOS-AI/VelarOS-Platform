import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { relative, resolve } from 'node:path'

import type { ResolvedConfig } from '../config/types.js'
import { isAbsoluteLikePath, normalizePathSeparators } from '../utils/paths.js'

import { type ParsedArgs, toBoolean, toString, toStringArray } from './argv.js'

interface CliFileScopeResult {
  /** 缺席为全配置范围；空数组明确表示用户选择的空集。 */
  selection: readonly string[] | undefined
  files: string[]
  requestedInputs: string[]
}

const SupportedFileExtensions = new Set(['.ts', '.tsx', '.js', '.mjs'])

/** CLI 选择独立于配置 include/exclude，交集由共享文件收集器统一执行。 */
function resolveCliFileScope(config: ResolvedConfig, args: ParsedArgs): CliFileScopeResult {
  const requestedInputs = [
    ...args.positionals,
    ...toStringArray(args.options.file).map((file) => `--file ${file}`),
    ...['changed', 'diff', 'staged']
      .filter((key) => toBoolean(args.options[key]))
      .map((key) => `--${key}`),
  ]
  const active = requestedInputs.length > 0
  const files = collectCliFileScopeFiles(config.rootDir, args)
  return {
    selection: active
      ? files.flatMap((file) => fileScopePatternsFor(config.rootDir, file))
      : undefined,
    files,
    requestedInputs,
  }
}

function collectCliFileScopeFiles(rootDir: string, args: ParsedArgs): string[] {
  const explicit = [...args.positionals, ...toStringArray(args.options.file)]
  const wantsChanged = toBoolean(args.options.changed) || toBoolean(args.options.diff)
  const changed = wantsChanged ? collectChangedFiles(rootDir, args) : []
  const staged = toBoolean(args.options.staged) ? collectStagedFiles(rootDir) : []
  const files = [...explicit, ...changed, ...staged].map((file) =>
    normalizeFileScopePath(rootDir, file)
  )
  return [...new Set(files)].filter((file) => {
    if (!file) return false
    if (looksLikeGlob(file) || !file.includes('.')) return true
    if ([...SupportedFileExtensions].some((extension) => file.endsWith(extension))) return true
    const absolute = resolve(rootDir, file)
    return existsSync(absolute) && statSync(absolute).isDirectory()
  })
}

function collectChangedFiles(rootDir: string, args: ParsedArgs): string[] {
  const base = toString(args.options.base)
  if (base) return gitFiles(rootDir, ['diff', '--name-only', '--relative', '-z', base, '--'])
  return [
    ...collectStagedFiles(rootDir),
    ...gitFiles(rootDir, ['diff', '--name-only', '--relative', '-z', '--']),
    ...gitFiles(rootDir, ['ls-files', '-z', '--others', '--exclude-standard']),
  ]
}

function collectStagedFiles(rootDir: string): string[] {
  return gitFiles(rootDir, ['diff', '--name-only', '--relative', '-z', '--cached', '--'])
}

/** Git 的失败不等于有效空 diff；NUL 协议保持空格、中文和换行文件名原样。 */
function gitFiles(rootDir: string, args: string[]): string[] {
  const result = spawnSync('git', args, { cwd: rootDir, encoding: 'utf8' })
  if (result.error || result.status !== 0) {
    throw new Error(
      `arch-guard: git ${args.join(' ')} failed in ${rootDir}: ${result.stderr?.trim() || result.error?.message || `exit ${result.status}, signal ${result.signal}`}`,
      result.error ? { cause: result.error } : undefined
    )
  }
  return result.stdout.split('\0').filter((file) => file.length > 0)
}

function fileScopePatternsFor(rootDir: string, file: string): string[] {
  if (looksLikeGlob(file)) return [file]
  const absolute = resolve(rootDir, file)
  if (existsSync(absolute) && statSync(absolute).isDirectory())
    return [file === '.' ? '**/*' : `${file}/**`]
  if (!file.includes('.')) return [`${file}/**`]
  return [file]
}

function normalizeFileScopePath(rootDir: string, file: string): string {
  if (file.length === 0) return ''
  const normalized = normalizePathSeparators(file).replace(/^\.\/+/, '')
  if (looksLikeGlob(normalized)) return normalized.replace(/\/+$/, '')
  const absolute = isAbsoluteLikePath(file) ? file : resolve(rootDir, file)
  return normalizePathSeparators(relative(rootDir, absolute)) || '.'
}

function looksLikeGlob(file: string): boolean {
  return /[*?[\]{}]/.test(file)
}

/** 空选择只收窄文件扫描；直接读取清单等检查仍实际执行。 */
function describeEmptyFileScope(scope: CliFileScopeResult): string | undefined {
  if (scope.selection === undefined || scope.selection.length > 0) return undefined
  return `${scope.requestedInputs.join(' ')} resolved to 0 scannable files (arch-guard only reads .ts/.tsx/.js/.mjs)`
}

export { describeEmptyFileScope, resolveCliFileScope }
