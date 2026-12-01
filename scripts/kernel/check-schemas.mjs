#!/usr/bin/env bun
// 对照已审快照核验 Kernel wire 协议形状。
//
// 协议 schema 实现在 packages/kernel/src/utils/wire，当前快照由 Kernel 构建生成。
//
// 有意更新快照时设置 SCHEMA_BASELINE_UPDATE=1 并运行 bun run check:kernel-schemas。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const RepoRoot = resolve(HERE, '../..')
const BaselinePath = join(RepoRoot, 'baselines', 'kernel', 'kernel-wire-schema-snapshot.json')
const SnapshotPath = join(RepoRoot, 'packages', 'kernel', 'dist', 'schema-snapshot.json')
const UpdateInstructions =
  '审核协议形状后，设置 SCHEMA_BASELINE_UPDATE=1，运行 bun run check:kernel-schemas，并在提交中说明差异。'

function stableStringify(value) {
  return JSON.stringify(value, (_key, val) => {
    if (val && typeof val === 'object' && !Array.isArray(val))
      return Object.fromEntries(Object.entries(val).sort(([a], [b]) => a.localeCompare(b)))
    return val
  })
}

if (!existsSync(SnapshotPath)) {
  console.error(
    `❌ @velaros-ai/kernel: 找不到 wire schema 快照(${SnapshotPath})——请先构建该包:bun run --cwd packages/kernel build`
  )
  process.exit(1)
}

const currentSnapshot = JSON.parse(readFileSync(SnapshotPath, 'utf8'))

if (process.env.SCHEMA_BASELINE_UPDATE === '1') {
  const existed = existsSync(BaselinePath)
  writeFileSync(BaselinePath, `${JSON.stringify(currentSnapshot, null, 2)}\n`)
  console.info(`✓ 基线已${existed ? '更新' : '生成'}:${BaselinePath}`)
  process.exit(0)
}

if (!existsSync(BaselinePath)) {
  console.error(`❌ Kernel wire schema 的已审快照缺失（${BaselinePath}）。`)
  console.error(UpdateInstructions)
  process.exit(1)
}

const baselineSnapshot = JSON.parse(readFileSync(BaselinePath, 'utf8'))
const drift = []
if (currentSnapshot.protocolVersion !== baselineSnapshot.protocolVersion) {
  drift.push(
    `protocolVersion ${baselineSnapshot.protocolVersion}→${currentSnapshot.protocolVersion}`
  )
}

const currentSchemas = currentSnapshot.schemas ?? {}
const baselineSchemas = baselineSnapshot.schemas ?? {}
for (const name of new Set([...Object.keys(currentSchemas), ...Object.keys(baselineSchemas)])) {
  if (!(name in baselineSchemas)) drift.push(`+${name}`)
  else if (!(name in currentSchemas)) drift.push(`-${name}`)
  else if (stableStringify(currentSchemas[name]) !== stableStringify(baselineSchemas[name]))
    drift.push(`~${name}`)
}

if (drift.length > 0) {
  console.error(`❌ Kernel wire schema 快照与基线不一致:${drift.join(', ')}`)
  console.error(UpdateInstructions)
  process.exit(1)
}

console.info(
  `✓ Kernel wire schema 快照 ${Object.keys(currentSchemas).length} 个 schema 与基线一致(protocol v${currentSnapshot.protocolVersion})`
)
