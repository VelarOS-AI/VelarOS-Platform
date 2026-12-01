import { execFileSync } from 'node:child_process'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const pathspecs = process.argv.slice(2).filter((arg, index) => index !== 0 || arg !== '--')
const files = execFileSync(
  'git',
  ['ls-files', '--cached', '--others', '--exclude-standard', '--eol', '-z', '--', ...pathspecs],
  { cwd: root, encoding: 'utf8' }
)

let changed = 0
for (const record of new Set(files.split('\0'))) {
  const tab = record.indexOf('\t')
  if (tab < 0) continue
  const metadata = record.slice(0, tab)
  if (!/\bw\/(?:lf|crlf|mixed)\b/u.test(metadata) || /\battr\/-text\b/u.test(metadata)) continue
  const target = /\beol=crlf\b/u.test(metadata) ? 'crlf' : 'lf'
  if (metadata.includes(`w/${target} `)) continue
  const path = join(root, record.slice(tab + 1))
  if (!(await lstat(path)).isFile()) continue
  // 按字节替换换行，保留编码、BOM 和正文。
  const original = await readFile(path)
  const normalized = Buffer.from(
    original.toString('latin1').replace(/\r?\n/gu, target === 'crlf' ? '\r\n' : '\n'),
    'latin1'
  )
  if (normalized.equals(original)) continue
  await writeFile(path, normalized)
  changed += 1
}

console.log(`已修复 ${changed} 个文件的换行符。`)
