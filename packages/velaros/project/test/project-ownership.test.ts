import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { typeScriptProjects } from '../index'
import { groupFilesByTypeScriptProject } from '../utils/language/typescript-config'

test('editor and diagnostics agree on narrow configs, JS preference and cyclic references', async () => {
  const root = await mkdtemp(join(tmpdir(), 'project-ownership-'))
  try {
    const write = async (name: string, value: unknown) =>
      writeFile(join(root, name), JSON.stringify(value))
    for (const dir of ['src', 'web', 'node_modules']) await mkdir(join(root, dir))
    const web = join(root, 'web/main.ts'),
      src = join(root, 'src/index.ts')
    await write('src/index.ts', 1)
    await write('web/main.ts', 2)
    await write('web/app.js', 0)
    await write('tsconfig.json', { include: ['src', 'web'] })
    await write('tsconfig.web.json', {
      include: ['web/*.ts'],
      compilerOptions: { paths: { '@/*': ['./web/*'] } },
    })
    await write('node_modules/tsconfig.json', { include: ['../web'] })
    await write('jsconfig.json', { include: ['web/*.js'] })
    const candidates = typeScriptProjects.candidates(root)
    expect(candidates).toHaveLength(3)
    const config = typeScriptProjects.resolveConfig(root, web, () => candidates)
    expect(config.configPath).toBe(join(root, 'tsconfig.web.json'))
    expect(config.compilerOptions.paths).toEqual({ '@/*': ['./web/*'] })
    expect([...typeScriptProjects.files(config, web, [], false).keys()]).toEqual([
      typeScriptProjects.paths.normalize(web),
    ])
    expect(groupFilesByTypeScriptProject(root, [src, web])).toHaveLength(2)
    expect(typeScriptProjects.resolveConfig(root, join(root, 'web/app.js')).configPath).toBe(
      join(root, 'jsconfig.json')
    )
    await write('tsconfig.json', { references: [{ path: './custom.json' }], files: [] })
    await write('custom.json', { include: ['web'], references: [{ path: './tsconfig.json' }] })
    expect(typeScriptProjects.resolveConfig(root, web).configPath).toBe(join(root, 'custom.json'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
