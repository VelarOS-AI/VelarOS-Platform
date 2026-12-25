import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

function bun(cwd, ...args) {
  execFileSync('bun', args, { cwd, stdio: 'inherit' })
}

export function buildHostRuntime(directory) {
  bun(directory, 'install', '--frozen-lockfile', '--ignore-scripts')
  bun(directory, 'run', 'build')
}

// 从仓库外解依赖，确保测试只读到候选包声明的公开入口和宿主提供的 peer。
export async function validateHostRuntime({ directory, manifest }, archive) {
  const root = await mkdtemp(path.join(tmpdir(), 'velaros-host-consumer-'))
  const base = '@velaros-ai/velaros'
  try {
    for (const [product, version, electron] of [
      ['minimum', '1.0.16', '41.10.3'],
      ['previous', '1.0.17', '44.0.0'],
      ['ade', '1.0.29', '41.10.3'],
      ['desktop', '1.0.29', '44.0.0'],
    ]) {
      const cwd = path.join(root, product)
      await mkdir(cwd)
      const dependencies = {
        ...manifest.devDependencies,
        electron,
        [base]:
          'https://github.com/VelarOS-AI/VelarOS-Platform/releases/download/v' +
          version +
          '/velaros-ai-velaros-' +
          version +
          '.tgz',
        [manifest.name]: 'file:' + archive,
      }
      await writeFile(
        path.join(cwd, 'package.json'),
        JSON.stringify({ private: true, type: 'module', dependencies })
      )
      bun(cwd, 'install', '--ignore-scripts')
      bun(cwd, 'install', '--frozen-lockfile', '--ignore-scripts')
      const imports = []
      for (const key of Object.keys(manifest.exports)) {
        if (
          key === './package.json' ||
          key.endsWith('.ps1') ||
          key.endsWith('.cjs') ||
          key.endsWith('.mjs')
        )
          continue
        imports.push(`export * as ${key.slice(2)} from '${manifest.name}${key.slice(1)}'`)
      }
      assert(imports.length > 0)
      await writeFile(path.join(cwd, 'consumer.ts'), imports.join('\n'))
      bun(
        cwd,
        'run',
        'tsc',
        '--noEmit',
        '--strict',
        '--module',
        'NodeNext',
        '--target',
        'es2023',
        '--lib',
        'ES2023,DOM,DOM.Iterable',
        'consumer.ts'
      )
      await copyFile(path.join(directory, 'runtime.test.ts'), path.join(cwd, 'runtime.test.ts'))
      const env = { ...process.env }
      delete env.NODE_TEST_CONTEXT
      execFileSync(process.execPath, ['--test', 'runtime.test.ts'], { cwd, stdio: 'inherit', env })
    }
    const suite = 'cross-host.test.mjs'
    await copyFile(path.join(directory, suite), path.join(root, suite))
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    execFileSync(process.execPath, ['--test', suite], { cwd: root, stdio: 'inherit', env })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
