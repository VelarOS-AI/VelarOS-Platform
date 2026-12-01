import type ts from 'typescript'

import { CodeSurfaceTuning } from './tuning.js'

/** 为检查器的结构化诊断生成有界源码行与列定位。 */
export function renderDiagnosticFrame(file: ts.SourceFile, line: number, column: number): string {
  // 复用诊断位置已经建立的行索引，只读这一行；CRLF 需要去掉两个字符。
  const source = file.text
  const starts = file.getLineStarts()
  const start = starts[line - 1] ?? source.length
  const next = starts[line]
  const end =
    next === undefined
      ? source.length
      : next - (source[next - 1] === '\n' && source[next - 2] === '\r' ? 2 : 1)
  const limit = start + CodeSurfaceTuning.frameLineChars
  const text = end > limit ? `${source.slice(start, limit)}…` : source.slice(start, end)
  const gutter = String(line)
  const caret = Math.max(0, Math.min(column - 1, text.length))
  return `${gutter} | ${text}\n${' '.repeat(gutter.length)} | ${' '.repeat(caret)}^`
}
