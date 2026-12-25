import { constants } from 'node:fs'
import { access, stat, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, sep } from 'node:path'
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
export async function installedCommand(commands: readonly string[]) {
  const local = await findExecutable(
    commands,
    searchDirectories(),
    process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : ['']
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
