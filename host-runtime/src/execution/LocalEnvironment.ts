import { constants } from 'node:fs'
import { access, stat, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, sep, win32 } from 'node:path'
import { Log } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
function searchDirectories() {
  const home = homedir()
  return [
    ...new Set([
      ...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute),
      join(home, '.local', 'bin'),
      join(home, '.cargo', 'bin'),
      ...(process.platform === 'win32'
        ? [join(home, 'AppData', 'Roaming', 'npm'), join(home, 'scoop', 'shims')]
        : ['/opt/homebrew/bin', '/usr/local/bin']),
    ]),
  ]
}

export function toolDirectory(name: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/u.test(name))
    throw new AppError('VALIDATION', 'Invalid command')
  return join(homedir(), '.local', 'share', 'velaros', 'tools', name)
}
// Git for Windows 常只把 Git\cmd 加入 PATH。排除 WSL 启动器，它无法直接运行宿主的脚本路径。
export function windowsBashDirectories(env: NodeJS.ProcessEnv, directories: string[]) {
  const roots = [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']]
    .filter((path): path is string => !!path && win32.isAbsolute(path))
    .map((path) => win32.join(path, 'Git'))
  if (env.LOCALAPPDATA && win32.isAbsolute(env.LOCALAPPDATA))
    roots.push(win32.join(env.LOCALAPPDATA, 'Programs', 'Git'), win32.join(env.LOCALAPPDATA, 'Git'))
  const entries = directories.filter(
    (path) => !['system32', 'syswow64', 'windowsapps'].includes(win32.basename(path).toLowerCase())
  )
  for (const path of entries)
    if (win32.basename(path).toLowerCase() === 'cmd') roots.push(win32.dirname(path))
  return [...new Set([...entries, ...roots.map((root) => win32.join(root, 'bin'))])]
}

export async function installedCommand(commands: readonly string[]) {
  const windowsBash =
    process.platform === 'win32' && commands.length === 1 && commands[0] === 'bash'
  const directories = searchDirectories()
  const local = await findExecutable(
    commands,
    windowsBash ? windowsBashDirectories(process.env, directories) : directories,
    windowsBash ? ['.exe'] : process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : ['']
  )
  if (local) return local
  for (const name of commands) {
    const directory = toolDirectory(name)
    try {
      const file = await realpath(
        join(directory, await readFile(join(directory, 'entry.txt'), 'utf8'))
      )
      if (!file.startsWith((await realpath(directory)) + sep) || !(await stat(file)).isFile())
        continue
      await access(file, constants.X_OK)
      return file
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        Log.tag('LocalTools').debug('Tool unavailable', error)
    }
  }
}

export async function findExecutable(
  commands: readonly string[],
  directories: readonly string[],
  extensions: readonly string[]
) {
  for (const directory of directories)
    for (const command of commands)
      for (const extension of extensions) {
        if (
          process.platform === 'win32' &&
          command.startsWith('python') &&
          /[\\/]WindowsApps$/iu.test(directory)
        )
          continue
        const file = join(directory, command + extension)
        if (process.platform === 'darwin' && file === '/usr/bin/python3') continue
        try {
          if (!(await stat(file)).isFile()) continue
          await access(file, constants.X_OK)
          return file
        } catch (error) {
          if (
            !['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')
          )
            Log.tag('LocalTools').debug('检查本机工具失败', error)
          continue
        }
      }
  return undefined
}
