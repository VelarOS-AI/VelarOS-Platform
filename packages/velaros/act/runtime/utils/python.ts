import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

/** 仅在宿主路径寻找解释器，不搜索工作区或执行待审批的代码。保留虚拟环境的符号链接。 */
export function pythonExecutable(
  configured: string | false | undefined,
  path: string | undefined
): Optional<string> {
  if (configured === false) return undefined
  const candidates =
    configured === undefined
      ? (path ?? '')
          .split(delimiter)
          .filter(isAbsolute)
          .map((dir) => join(dir, process.platform === 'win32' ? 'python.exe' : 'python3'))
      : [configured]
  return candidates.find((candidate) => {
    if (!isAbsolute(candidate)) return false
    try {
      accessSync(candidate, constants.X_OK)
      return statSync(candidate).isFile()
    } catch {
      return false
    }
  })
}

/** 源码和输入均从 stdin 解码。argv 只有固定脚本，避免命令转义和参数长度限制。 */
export const PythonEntry = [
  'import sys, json',
  'source, data, blobs = json.load(sys.stdin)',
  'scope = {"__name__":"__main__", "velaros_input":data, "velaros_blobs":blobs}',
  'exec(compile(source, "<velaros>", "exec"), scope)',
].join('\n')
