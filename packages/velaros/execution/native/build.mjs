import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'win32') throw new Error('Windows process host must be built on Windows')
const root = dirname(fileURLToPath(import.meta.url))
const output = resolve(process.argv[2] ?? resolve(root, `win32-${process.arch}`))
mkdirSync(output, { recursive: true })
const objects = mkdtempSync(join(tmpdir(), 'velaros-process-host-'))
try {
  const result = spawnSync(
    'cl.exe',
    [
      '/nologo',
      '/std:c++17',
      '/EHsc',
      '/W4',
      '/WX',
      '/O2',
      '/MT',
      '/DUNICODE',
      '/D_UNICODE',
      `/Fe:${resolve(output, 'velaros-process-host.exe')}`,
      resolve(root, 'windows-process-host.cpp'),
      resolve(root, 'windows-rehearsal.cpp'),
      'Advapi32.lib',
      'OneCore.lib',
      'Userenv.lib',
    ],
    { cwd: objects, stdio: 'inherit', timeout: 120_000, windowsHide: true }
  )
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`Windows process host build failed (${result.status})`)
} finally {
  rmSync(objects, { recursive: true, force: true })
}
