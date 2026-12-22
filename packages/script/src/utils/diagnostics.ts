import ts from 'typescript'

import { CodeSurfaceTuning } from './tuning.js'

/** 只为没有解析到的裸包补充建议，其他 Node 异常保留原文。 */
export function explainDevFailure(code: string, message: string): string {
  if (
    ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(code) &&
    /^Cannot find (?:package|module) ['"][a-zA-Z0-9@_-][\w@./-]*['"]/u.test(message)
  )
    return (
      message +
      '\n请核对包名与 runtime.inventory.packages。可改用 Node 标准库或已安装的包，重试前核对已发生的写入。'
    )
  return message
}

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
