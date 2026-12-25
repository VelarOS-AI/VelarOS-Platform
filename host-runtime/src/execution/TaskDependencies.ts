import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { toolDirectory } from './LocalEnvironment.js'
import { Log } from '@velaros-ai/velaros/core'

const run = promisify(execFile)
export const pythonPackages: Record<string, string> = {
  pandas: 'pandas',
  numpy: 'numpy',
  openpyxl: 'openpyxl',
  PIL: 'Pillow',
  matplotlib: 'matplotlib',
  pypdf: 'pypdf',
  docx: 'python-docx',
  pptx: 'python-pptx',
  xlsxwriter: 'XlsxWriter',
  bs4: 'beautifulsoup4',
  requests: 'requests',
  lxml: 'lxml',
}
export function dependencyHint(stderr: string, stdout: string, failed: boolean) {
  if (failed) {
    const missing = stderr.match(/ModuleNotFoundError: No module named ['"]([\w]+)['".]/u)?.[1]
    if (missing && Object.hasOwn(pythonPackages, missing)) return 'missing:python:' + missing
    const command =
      stderr.match(
        /(?:spawn(?:Sync)? |Command failed with ENOENT: )([a-z][\w.+-]*)(?: ENOENT|\s|$)/iu
      )?.[1] ?? stderr.match(/(?:^|\s)([a-z][\w.+-]*): (?:command )?not found/mu)?.[1]
    if (command) return 'missing:' + command
  } else {
    const names = [...stdout.matchAll(/^(?:from|import) (\w+)\b/gmu)]
      .map((m) => m[1])
      .filter((name) => Object.hasOwn(pythonPackages, name))
    if (names.length) return 'imports:' + [...new Set(names)].sort().join(',')
  }
}
/** 只为明确批准的库创建独立环境。固定参数和上游，项目文件不能提供安装命令。 */
export async function prepareLibraries(
  root: string,
  python: string,
  modules: string[],
  signal: AbortSignal,
  approve: (text: string, signal: AbortSignal) => Promise<boolean>,
  allowed: () => boolean
) {
  const packages = modules.map((name) => pythonPackages[name]).sort()
  const id = createHash('sha256')
    .update(JSON.stringify([root, python, packages]))
    .digest('hex')
  const directory = toolDirectory('venv-' + id)
  const interpreter = join(
    directory,
    process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python3'
  )
  const marker = join(directory, 'verified')
  const options = { signal, timeout: 120000, windowsHide: true }
  const check = async (file: string) => {
    try {
      await run(
        file,
        [
          '-I',
          '-c',
          'import importlib.util,sys;sys.exit(not all(importlib.util.find_spec(x) for x in sys.argv[1:]))',
          ...modules,
        ],
        options
      )
      return true
    } catch {
      signal.throwIfAborted()
      return false
    }
  }
  if (!allowed()) return
  if (await check(python)) return python
  if ((await readFile(marker, 'utf8').catch(() => null)) === id && (await check(interpreter)))
    return interpreter
  if (
    !allowed() ||
    !(await approve(['Python · PyPI', packages.join(', '), directory].join('\n'), signal))
  )
    return
  let created = false
  try {
    if (!allowed()) return
    signal.throwIfAborted()
    await mkdir(dirname(directory), { recursive: true })
    await mkdir(directory, { mode: 0o700 })
    created = true
    await run(python, ['-I', '-m', 'venv', directory], options)
    if (!allowed()) return
    await run(
      interpreter,
      [
        '-I',
        '-m',
        'pip',
        '--isolated',
        'install',
        '--only-binary=:all:',
        '--index-url',
        'https://pypi.org/simple',
        ...packages,
      ],
      options
    )
    if (!allowed() || !(await check(interpreter))) return
    await writeFile(marker, id, { flag: 'wx' })
    created = false
    return interpreter
  } catch (error) {
    signal.throwIfAborted()
    Log.tag('Environment').debug('Dependency preparation failed', {
      name: error instanceof Error ? error.name : 'unknown',
    })
    return
  } finally {
    if (created) await rm(directory, { recursive: true, force: true })
  }
}
