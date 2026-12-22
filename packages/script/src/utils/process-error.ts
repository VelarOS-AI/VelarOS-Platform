import { isEmpty, isNull } from '@velaros-ai/core'

import { CodeSurfaceErrorCodes } from '../contract/constants.js'

import { CodeSurfaceTuning } from './tuning.js'

/** 普通非零退出时优先交付具体诊断，CLI 可能把错误写到 stdout。 */
export function readChildProcessDiagnostic(stderr: string, stdout: string): string {
  const errors = /\b(?:fatal )?error(?:\s+[A-Z]+\d+)?\s*:/iu
  const errorLines = stderr.split(/\r?\n/u).map((line) => line.trim())
  const matched =
    errorLines.find((line) => errors.test(line)) ??
    stdout
      .split(/\r?\n/u)
      .find((line) => errors.test(line))
      ?.trim() ??
    errorLines.find(Boolean)
  return (matched ?? '').slice(0, CodeSurfaceTuning.stderrQuoteChars)
}

/** 将真实进程终止和有界诊断映射为程序失败。 */
export function describeChildExit(
  code: Nullable<number>,
  stderr: string
): {
  code: string
  message: string
} {
  if (stderr.includes('heap out of memory'))
    return {
      code: CodeSurfaceErrorCodes.tooLarge,
      message:
        `脚本把 ${CodeSurfaceTuning.heapMb}MB 堆用光了，已被终止。` +
        '别把结果整个攒在内存里——边拿边筛、只留要用的那几个字段，或者分几次做。',
    }
  const quoted = stderr.slice(0, CodeSurfaceTuning.stderrQuoteChars).trim()
  const why = isNull(code) ? '被信号杀掉' : `码 ${code}`
  return {
    code: CodeSurfaceErrorCodes.runnerCrashed,
    message: isEmpty(quoted) ? `隔离进程意外退出，${why}。` : `隔离进程意外退出，${why}：${quoted}`,
  }
}

/** 只解释明确的 Python 终止诊断。保留原退出码、调用效果和堆栈，不重试。 */
export function pythonFailureHint(stderr: string): string {
  const last = (stderr.trimEnd().split(/\r?\n/u).at(-1) ?? '').slice(
    0,
    CodeSurfaceTuning.stderrQuoteChars
  )
  const missing = /^ModuleNotFoundError: No module named '([a-zA-Z_][\w.]*)'/u.exec(last)
  if (missing) {
    const name = missing[1]!
    const alternatives: Record<string, string> = {
      pandas: 'csv、json',
      numpy: 'math、statistics',
      requests: 'urllib.request',
      bs4: 'html.parser',
    }
    const alternative = Object.hasOwn(alternatives, name) ? alternatives[name] : undefined
    return (
      last +
      '。' +
      (alternative ? '可改用标准库 ' + alternative + '。' : '请核对导入名或改用已安装的库。') +
      '重试前先核对已发生的写入。'
    )
  }
  if (/^ImportError: cannot import name .+ from 'velaros'/u.test(last))
    return (
      last + '。用 from velaros import environment 查看 environment.modules；未授权能力不可调用。'
    )
  if (last.startsWith('FileNotFoundError:'))
    return last + '。请核对当前工作目录、文件名和上一步输出路径。'
  if (
    /^(?:SyntaxError|IndentationError|TabError|NameError|TypeError|ValueError|KeyError|AttributeError|RuntimeError):/u.test(
      last
    )
  )
    return last
  return ''
}
