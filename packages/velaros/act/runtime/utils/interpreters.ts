import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

import { AppError } from '@velaros-ai/core/error'
import type { NodeProcessResult } from '@velaros-ai/script'
import type { NodeExecutionEnvironmentOptions } from '../contract/requires.js'

/** 仅在宿主路径寻找解释器，不搜索工作区或执行待审批的代码。保留虚拟环境的符号链接。 */
function findExecutable(
  name: string,
  configured: string | false | undefined,
  path: string | undefined
): Optional<string> {
  if (configured === false) return undefined
  const candidates =
    configured === undefined
      ? (path ?? '')
          .split(delimiter)
          .filter(isAbsolute)
          .map((dir) => join(dir, process.platform === 'win32' ? `${name}.exe` : name))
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

// 只检查宿主文件，不启动版本探测或安装依赖。编译器仅在审批后运行。
const defaults = {
  bash: 'sh',
  sh: 'sh',
  ruby: 'rb',
  perl: 'pl',
  lua: 'lua',
  php: 'php',
  swift: 'swift',
  typescript: 'ts',
  go: 'go',
  c: 'c',
  cpp: 'cpp',
  rust: 'rs',
  Rscript: 'R',
  julia: 'jl',
} as const

/** 宿主创建时锁定可用命令，模型只能选名字。保留 Python 虚拟环境路径。 */
export function resolveInterpreters(options: NodeExecutionEnvironmentOptions) {
  const path = options.environment?.PATH ?? process.env.PATH
  const python = findExecutable(
    process.platform === 'win32' ? 'python' : 'python3',
    options.pythonExecutable,
    path
  )
  const files = new Map<
    string,
    { file: string; args: readonly string[]; extension: string; compile?: boolean }
  >()
  const commands: Readonly<Record<string, string>> = {
    typescript: 'bun',
    c: 'cc',
    cpp: 'c++',
    rust: 'rustc',
  }
  const configured = options.interpreters
  if (configured !== false) {
    for (const [name, extension] of Object.entries(defaults)) {
      if (configured && Object.hasOwn(configured, name)) continue
      const file = findExecutable(commands[name] ?? name, undefined, path)
      if (file)
        files.set(name, {
          file,
          args: name === 'go' ? ['run'] : [],
          extension,
          compile: ['c', 'cpp', 'rust'].includes(name),
        })
    }
    for (const [name, spec] of Object.entries(configured ?? {})) {
      if (!/^[a-zA-Z][a-zA-Z0-9_+-]{0,31}$/u.test(name) || ['node', 'python'].includes(name))
        throw new AppError('VALIDATION', `解释器名称无效或保留：${name}`)
      if (!spec) continue
      const extension = spec.extension ?? name
      if (!/^[a-zA-Z0-9_+-]{1,32}$/u.test(extension) || !isAbsolute(spec.executable))
        throw new AppError('VALIDATION', `解释器 ${name} 需要绝对路径和合法扩展名`)
      const file = findExecutable(name, spec.executable, path)
      if (file)
        files.set(name, { file, args: [...(spec.args ?? [])], extension, compile: spec.compile })
    }
  }
  return { python, files }
}

/** 不把异常终止或未回收的程序当作成功的上游。 */
export function processFailed(result: NodeProcessResult): boolean {
  return Boolean(
    result.exitCode !== 0 ||
      result.signal ||
      result.aborted ||
      result.timedOut ||
      result.cleanupIncomplete
  )
}

/** 保留实际退出事实，整条管道没有正常结束时标出停止位置。 */
export function stageFailure(
  result: NodeProcessResult,
  index: number,
  count: number,
  language: string,
  reason: string,
  onOutput: (text: string, stream: 'stderr') => void
): NodeProcessResult {
  const detail = `pipe ${index + 1}/${count} (${language}) ${reason}`
  onOutput(detail + '\n', 'stderr')
  return {
    ...result,
    exitCode: processFailed(result) ? result.exitCode : null,
    stderr: result.stderr + '\n' + detail,
  }
}

/** 源码和输入均从 stdin 解码。argv 只有固定脚本，避免命令转义和参数长度限制。 */
export const PythonEntry = String.raw`import sys, json, types, importlib.util
source, data, blobs, bridge, languages = json.load(sys.stdin)
module = types.ModuleType("velaros")
def has_package(name):
    if not isinstance(name, str) or not name.isidentifier():
        raise ValueError("Use a top-level import name, e.g. PIL")
    return importlib.util.find_spec(name) is not None
scope = {"__name__":"__main__", "velaros_input":data, "velaros_blobs":blobs}
if bridge:
    import http.client, socket, functools
    def call(binding, operation, payload=None, /, **fields):
        if payload is not None and fields:
            raise TypeError("Pass a dict or keyword arguments")
        body = json.dumps({"namespace":binding["namespace"], "operation":operation,
                           "input":fields if payload is None else payload}, allow_nan=False).encode()
        headers = ("POST / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n"
                   "Authorization: Bearer " + bridge["token"] + "\r\n"
                   "Content-Type: application/json\r\nContent-Length: " + str(len(body)) + "\r\n\r\n")
        packet = headers.encode("ascii") + body
        if sys.platform == "win32":
            channel = open(bridge["socket"], "r+b", buffering=0)
        else:
            channel = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        with channel:
            if sys.platform == "win32":
                channel.write(packet)
                peer = types.SimpleNamespace(makefile=lambda mode: channel)
            else:
                channel.connect(bridge["socket"])
                channel.sendall(packet)
                peer = channel
            with http.client.HTTPResponse(peer) as response:
                response.begin()
                result = json.loads(response.read())
        if "error" in result:
            error = RuntimeError(result["error"]["message"])
            error.code = result["error"]["code"]
            raise error
        return result.get("value")
    for binding in bridge["bindings"]:
        methods = {op:functools.partial(call,binding,op) for op in binding["operations"]}
        for op, method in methods.items():
            method.__doc__ = binding.get("help", {}).get(op, op + "(dict or keywords)")
        setattr(module, binding["member"], types.SimpleNamespace(**methods))
    if hasattr(module, "project"):
        project = module.project
        files = types.SimpleNamespace()
        if hasattr(project, "snapshot"):
            def read(path):
                """Read text using the authorized project snapshot. Pass a project-relative path."""
                snapshot = project.snapshot(files=[{"path":path, "key":"text", "purpose":"Read project text"}])
                return snapshot["value"]["files"][0]["text"]
            files.read = read
        if hasattr(project, "commit"):
            def write(path, text, *, before=None):
                """Commit text. Pass before=prior_text for updates, or omit before to create only."""
                if not isinstance(text, str) or (before is not None and not isinstance(before, str)):
                    raise TypeError("Pass text and the exact prior text, or before=None to create")
                return project.commit(changes=[{"path":path,"before":before,"after":text}])
            files.write = write
        if vars(files):
            module.files = files
module.environment = types.SimpleNamespace(
    python=sys.version.split()[0], languages=languages, has=has_package,
    modules=sorted(k for k in vars(module) if not k.startswith("_")))
sys.modules["velaros"] = module
exec(compile(source, "<velaros>", "exec"), scope)`
