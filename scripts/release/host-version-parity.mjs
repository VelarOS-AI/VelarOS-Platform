#!/usr/bin/env node
// 用途：比对工作区 @velaros-ai/velaros 与两个宿主实际安装的副本，报告版本与子路径差异。
//
// 背景：发布产物是打包布局（每个包落在 modules/<包名>/dist 下，子路径由打包阶段重写），
// 工作区包是未打包布局（每个包各自一份 dist）。两套映射并不等价，直接把宿主链接到工作区目录
// 会让 `@velaros-ai/velaros/core` 这类跨包子路径直接解析失败。这个检查把这种不一致提前暴露，
// 而不是等到宿主类型检查时才以一堆无关错误的形式出现。
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ScriptDirectory = dirname(fileURLToPath(import.meta.url))
const RepositoryRoot = resolve(ScriptDirectory, '../..')
const WorkspaceRoot = resolve(RepositoryRoot, '..')
const PackageName = '@velaros-ai/velaros'
const Hosts = ['VelarOS-Desktop', 'VelarOS-Workbench']

function readManifest(path) {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function exportKeys(manifest) {
  return Object.keys(manifest?.exports ?? {}).sort()
}

const workspace = readManifest(resolve(RepositoryRoot, 'packages/velaros/package.json'))
if (!workspace) {
  console.error('找不到工作区包：packages/velaros/package.json')
  process.exit(2)
}
const workspaceExports = exportKeys(workspace)
const rows = []
for (const host of Hosts) {
  const installed = readManifest(
    resolve(WorkspaceRoot, host, 'node_modules', '@velaros-ai', 'velaros', 'package.json')
  )
  if (!installed) {
    rows.push({ host, installed: null })
    continue
  }
  const installedExports = exportKeys(installed)
  rows.push({
    host,
    installed,
    onlyInstalled: installedExports.filter((key) => !workspaceExports.includes(key)),
    onlyWorkspace: workspaceExports.filter((key) => !installedExports.includes(key)),
    layout: installedExports.some((key) =>
      String(installed.exports[key]?.import ?? '').includes('/modules/')
    )
      ? 'packed'
      : 'workspace',
  })
}

const report = process.argv.includes('--report')
const check = process.argv.includes('--check')
if (!report && !check) {
  console.error('用法：node scripts/release/host-version-parity.mjs --report | --check')
  process.exit(2)
}

let drifted = false
console.log(
  `工作区 ${PackageName}@${workspace.version}：${workspaceExports.length} 个子路径（未打包布局）`
)
for (const row of rows) {
  if (!row.installed) {
    drifted = true
    console.log(`- ${row.host}：未安装 ${PackageName}`)
    continue
  }
  const versionDiffers = row.installed.version !== workspace.version
  // 版本一致的打包布局是正常状态：子路径集合本来就不同，只有布局或版本不对才算漂移。
  if (versionDiffers || row.layout !== 'packed') drifted = true
  console.log(
    `- ${row.host}：已安装 ${row.installed.version}（${row.layout} 布局，${exportKeys(row.installed).length} 个子路径）`
  )
  if (versionDiffers)
    console.log(`    版本落后：已安装 ${row.installed.version}，工作区 ${workspace.version}`)
  if (row.onlyInstalled.length)
    console.log(
      `    仅打包产物有：${row.onlyInstalled.slice(0, 8).join(' ')}${row.onlyInstalled.length > 8 ? ' …' : ''}`
    )
  if (row.onlyWorkspace.length)
    console.log(
      `    仅工作区有：${row.onlyWorkspace.slice(0, 8).join(' ')}${row.onlyWorkspace.length > 8 ? ' …' : ''}`
    )
}

if (!drifted) {
  console.log('宿主与工作区一致，可以链接验证。')
  process.exit(0)
}

console.log('')
console.log('结论：宿主当前用的是发布副本，工作区改动不会进入宿主。')
console.log('链接验证前必须先产出一份打包布局的包（release:dry-run 或正式发布），')
console.log('直接把宿主指向 packages/velaros 会丢失 ./core 等跨包子路径。')
process.exit(check ? 1 : 0)
