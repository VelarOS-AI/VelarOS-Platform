/**
 * arch-guard 专有行内「暂缓」标记（与 ESLint / TypeScript suppress 区分开）。
 *
 * 语法见本包 README 的 "Temporary suppressions" 小节。
 */
import { resolve } from 'node:path'

import { forEachComment, parseSourceFile } from '../utils/ts.js'

import type { SharedCache } from './context.js'
import type { CheckReport } from './report.js'
import type { Violation } from './violation.js'

/** 单行/邻近行：暂缓指定 check 或 rule 在某个位置的报告。 */
const ARCH_GUARD_SUSPEND_LINE = '@arch-guard:suspend'

/** 文件头：暂缓整个文件内某 check 的报告（仅扫描文件前若干行）。 */
const ARCH_GUARD_SUSPEND_FILE = '@arch-guard:suspend-file'

/** 通配暂缓（同一行邻近标记）：仅在「理由」足够长时使用。 */
const ARCH_GUARD_SUSPEND_ALL = '*'

const FILE_HEAD_SCAN_LINES = 120
const LINE_MARKER_LOOKBACK = 36
const LINE_SUSPEND_REASON_MIN = 8
const WILDCARD_REASON_MIN = 24

interface ParsedSuspend {
  readonly scopes: readonly string[]
  readonly reason: string
  readonly fileScope: boolean
}

function splitReasonPayload(rest: string): { scopesPart: string; reason: string } | null {
  const idxEnglish = rest.indexOf('Reason:')
  if (idxEnglish >= 0)
    return {
      scopesPart: rest.slice(0, idxEnglish).trim(),
      reason: rest.slice(idxEnglish + 'Reason:'.length).trim(),
    }
  const idxCn = rest.indexOf('理由：')
  if (idxCn >= 0)
    return {
      scopesPart: rest.slice(0, idxCn).trim(),
      reason: rest.slice(idxCn + '理由：'.length).trim(),
    }
  const idxAscii = rest.indexOf('理由:')
  if (idxAscii >= 0)
    return {
      scopesPart: rest.slice(0, idxAscii).trim(),
      reason: rest.slice(idxAscii + '理由:'.length).trim(),
    }
  return null
}

function reasonLenOk(reason: string, scopes: readonly string[]): boolean {
  const n = [...reason].length
  if (scopes.includes(ARCH_GUARD_SUSPEND_ALL)) return n >= WILDCARD_REASON_MIN
  return n >= LINE_SUSPEND_REASON_MIN
}

function parseSuspendBody(body: string, fileScope: boolean): ParsedSuspend | null {
  const split = splitReasonPayload(body.trim())
  if (!split || split.reason.length === 0) return null

  const scopes = split.scopesPart
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)

  if (scopes.length === 0) return null
  if (fileScope && scopes.includes(ARCH_GUARD_SUSPEND_ALL)) return null

  if (!reasonLenOk(split.reason, scopes)) return null

  return { scopes, reason: split.reason, fileScope }
}

function tryParseSuspendFromCommentSlice(
  comment: string,
  fileScope: boolean
): ParsedSuspend | null {
  const token = fileScope ? ARCH_GUARD_SUSPEND_FILE : ARCH_GUARD_SUSPEND_LINE
  const idx = comment.indexOf(token)
  if (idx < 0) return null

  const after = comment.slice(idx + token.length).trimStart()
  if (after.length === 0) return null

  return parseSuspendBody(after, fileScope)
}

/** 只记录真实单行注释中的声明，行号沿用源码的物理坐标。 */
function collectCommentSuspends(filePath: string, text: string): Map<number, ParsedSuspend[]> {
  const sourceFile = parseSourceFile(filePath, text)
  const results = new Map<number, ParsedSuspend[]>()
  forEachComment(sourceFile, text, (_comment, position, rawText) => {
    if (/[\r\n\u2028\u2029]/u.test(rawText)) return
    if (rawText.startsWith('/*') && !rawText.endsWith('*/')) return
    const commentText = rawText.startsWith('//') ? rawText.slice(2) : rawText.slice(2, -2)
    const parsed = [
      tryParseSuspendFromCommentSlice(commentText, true),
      tryParseSuspendFromCommentSlice(commentText, false),
    ].filter((entry): entry is ParsedSuspend => entry !== null)
    if (parsed.length === 0) return
    const line = sourceFile.getLineAndCharacterOfPosition(position).line + 1
    const existing = results.get(line) ?? []
    existing.push(...parsed)
    results.set(line, existing)
  })
  return results
}

function scopeMatchesViolation(scope: string, violation: Violation): boolean {
  if (scope === ARCH_GUARD_SUSPEND_ALL) return true

  const ruleCompound = violation.ruleId

  if (scope.startsWith('rule:')) {
    const suffix = scope.slice('rule:'.length)
    return ruleCompound === suffix || ruleCompound.endsWith(`/${suffix}`)
  }

  return violation.checkId === scope
}

function suspendCoversViolation(parsed: ParsedSuspend, violation: Violation): boolean {
  return parsed.scopes.some((s) => scopeMatchesViolation(s, violation))
}

function violationHasInlineSuspend(
  violation: Violation,
  cache: SharedCache,
  rootDir: string
): boolean {
  if (!violation.file) return false

  const absPath = resolve(rootDir, violation.file)
  let text: string
  try {
    text = cache.readSource(absPath)
  } catch {
    return false
  }

  const comments = cache.memo(`inline-suspends:${absPath}`, () =>
    collectCommentSuspends(absPath, text)
  )
  const lineNum = violation.line
  for (const [line, suspends] of comments) {
    for (const parsed of suspends) {
      const coversLocation = parsed.fileScope
        ? line <= FILE_HEAD_SCAN_LINES
        : lineNum !== undefined && line <= lineNum && line > lineNum - LINE_MARKER_LOOKBACK
      if (coversLocation && suspendCoversViolation(parsed, violation)) return true
    }
  }

  return false
}

/**
 * 在 baseline 过滤前调用：删掉被 `@arch-guard:suspend*` 合规覆盖的违规。
 */
function applyInlineSuspendMarkers(report: CheckReport, rootDir: string, cache: SharedCache): void {
  for (const section of report.sections.values()) {
    let writeIndex = 0
    for (let readIndex = 0; readIndex < section.violations.length; readIndex += 1) {
      const v = section.violations[readIndex]!
      if (violationHasInlineSuspend(v, cache, rootDir)) {
        continue
      }
      section.violations[writeIndex] = v
      writeIndex += 1
    }
    section.violations.length = writeIndex
  }
}

export {
  applyInlineSuspendMarkers,
  ARCH_GUARD_SUSPEND_ALL,
  ARCH_GUARD_SUSPEND_FILE,
  ARCH_GUARD_SUSPEND_LINE,
}
