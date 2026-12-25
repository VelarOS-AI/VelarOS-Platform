import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile, copyFile, rm } from 'node:fs/promises'

process.chdir(import.meta.dirname)
await rm('dist', { recursive: true, force: true })
execFileSync(process.execPath, [fileURLToPath(import.meta.resolve('typescript/bin/tsc'))], {
  stdio: 'inherit',
})
await copyFile('src/updates/macCoreUpdateReuse.mjs', 'dist/updates/macCoreUpdateReuse.mjs')
for (const product of ['desktop', 'workbench']) {
  await mkdir('dist/' + product)
  for (const file of ['windows-maintenance.ps1', 'windows-update.cjs']) {
    const template = await readFile('src/updates/' + file, 'utf8')
    await writeFile('dist/' + product + '/' + file, template.replaceAll('__PRODUCT__', product))
  }
}
