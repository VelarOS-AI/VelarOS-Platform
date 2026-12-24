// 用途：从独占目录安装待发布的构建工具，验证归档和消费端协议。
import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile, copyFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
export async function validateHostBuild({ directory, manifest }, archive) {
  const cwd = await mkdtemp(join(tmpdir(), 'velaros-build-consumer-'))
  try {
    await writeFile(
      join(cwd, 'package.json'),
      JSON.stringify({
        private: true,
        type: 'module',
        devDependencies: { [manifest.name]: 'file:' + archive },
      })
    )
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const run = (program, args) => execFileSync(program, args, { cwd, env, stdio: 'inherit' })
    run('bun', ['install', '--ignore-scripts'])
    run('bun', ['install', '--ignore-scripts', '--frozen-lockfile'])
    await copyFile(join(directory, 'contract.test.mjs'), join(cwd, 'contract.test.mjs'))
    run(process.execPath, ['--test', 'contract.test.mjs'])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}
