import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { WorkspaceScript } from '../types/environment.js'

/** 内置脚本资源清单：单一真源随脚本包发布。 */
interface BuiltinScript {
  readonly name: string
  readonly version: number
  readonly sha256: string
  readonly description?: string
}

interface BuiltinManifest {
  readonly version: number
  readonly scripts: readonly BuiltinScript[]
}

interface WorkspaceScriptState {
  source: 'builtin' | 'registered'
  version: number
  sha256: string
  /** 旧清单不区分来源摘要与本地修改摘要；迁移时保守保留不同的文件。 */
  owner?: 'source' | 'workspace'
  deleted?: boolean
}

interface WorkspaceState {
  version: 1
  scripts: Record<string, WorkspaceScriptState>
}

interface ScriptSource {
  readonly name: string
  readonly type: 'builtin' | 'registered'
  readonly version: number
  readonly sha256: string
  readonly description?: string
  readonly preload: boolean
  readonly load: () => Promise<string>
}

const ScriptsDirectory = 'scripts'
const StateDirectory = '.velaros'
const StateFileName = 'workspace.json'

function resourcesDirectory(): string {
  return fileURLToPath(new URL('../../resources/scripts/', import.meta.url))
}

function sha256(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex')
}

async function readManifest(): Promise<BuiltinManifest> {
  const text = await readFile(join(resourcesDirectory(), 'manifest.json'), 'utf8')
  const manifest = JSON.parse(text) as BuiltinManifest
  if (!manifest || !Array.isArray(manifest.scripts)) throw new Error('内置脚本清单无效')
  return manifest
}

async function readState(path: string): Promise<WorkspaceState> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as WorkspaceState
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.scripts &&
      typeof parsed.scripts === 'object'
    )
      return parsed
  } catch (error) {
    if ((error as { code?: string })?.code !== 'ENOENT') throw error
  }
  return { version: 1, scripts: {} }
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

export interface WorkspaceScriptEntry {
  readonly module: string
  readonly documentationPath: string
  readonly summary?: string
  readonly preload?: boolean
  readonly source?: string
  readonly exports: readonly string[]
}

function scriptExports(source: string): string[] {
  const pattern =
    /^export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)|^export\s*\{([^}]+)\}/gmu
  return [
    ...new Set(
      [...source.matchAll(pattern)]
        .flatMap((match) =>
          match[1]
            ? [match[1]]
            : match[2]!.split(',').map(
                (name) =>
                  name
                    .trim()
                    .split(/\s+as\s+/u)
                    .pop()!
              )
        )
        .filter(Boolean)
    ),
  ]
}

/** 从脚本头部注释提取一行用途；无注释时不强制。 */
function scriptSummary(content: string): string | undefined {
  const head = content.slice(0, 2048)
  const block = /^\s*\/\*+[\s\S]*?\*\//u.exec(head)?.[0]
  const line = block
    ? block
        .replace(/^\s*\/\*+|\*\/\s*$/gu, '')
        .split('\n')
        .map((item) => item.replace(/^\s*\*+\s?/u, '').trim())
        .find(Boolean)
    : /^\s*\/\/(.+)$/mu.exec(head)?.[1]?.trim()
  return line ? line.slice(0, 160) : undefined
}

/** 宿主注册脚本与内置脚本合并为同一份来源表；同名时宿主注册优先。 */
async function scriptSources(
  registered: readonly WorkspaceScript[] | undefined
): Promise<ReadonlyMap<string, ScriptSource>> {
  const manifest = await readManifest()
  const sources = new Map<string, ScriptSource>()
  for (const entry of manifest.scripts) {
    sources.set(entry.name, {
      name: entry.name,
      type: 'builtin',
      version: entry.version,
      sha256: entry.sha256,
      description: entry.description,
      preload: false,
      load: async () => readFile(join(resourcesDirectory(), entry.name), 'utf8'),
    })
  }
  for (const entry of registered ?? []) {
    if (
      typeof entry?.name !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.js$/u.test(entry.name) ||
      typeof entry.content !== 'string'
    )
      continue
    const digest = sha256(entry.content)
    const existing = sources.get(entry.name)
    if (existing && existing.sha256 === digest && !entry.description && !entry.preload) continue
    sources.set(entry.name, {
      name: entry.name,
      type: 'registered',
      version: existing?.version ?? 1,
      sha256: digest,
      description: entry.description ?? existing?.description,
      preload: Boolean(entry.preload) || existing?.preload === true,
      load: async () => entry.content,
    })
  }
  return sources
}

/**
 * 把内置脚本与宿主注册脚本同步到会话工作区 `./scripts/`：缺失时写入；
 * 模型未修改过的脚本随版本刷新；模型修改或删除过的保留模型选择，不覆盖。
 * 返回该会话当前可导入的全部脚本（含预加载标记）。
 */
export async function syncWorkspaceScripts(
  cwd: string,
  signal?: AbortSignal,
  registered?: readonly WorkspaceScript[],
  includePreloadedSource: boolean = false
): Promise<readonly WorkspaceScriptEntry[]> {
  const scriptsDirectory = join(cwd, ScriptsDirectory)
  const statePath = join(cwd, StateDirectory, StateFileName)
  await mkdir(scriptsDirectory, { recursive: true, mode: 0o755 })
  await mkdir(dirname(statePath), { recursive: true, mode: 0o755 })
  const sources = await scriptSources(registered)
  const state = await readState(statePath)
  let changed = false

  for (const source of sources.values()) {
    signal?.throwIfAborted()
    const target = join(scriptsDirectory, source.name)
    const previous = state.scripts[source.name]
    if (await exists(target)) {
      const current = await readFile(target)
      const currentHash = sha256(current)
      if (previous?.owner === 'workspace' && !previous.deleted) continue
      const managed =
        !previous?.deleted &&
        (previous?.owner === 'source'
          ? currentHash === previous.sha256
          : currentHash === source.sha256)
      // 仅替换已确认由同步器安装、且仍与安装摘要一致的文件。
      // 旧清单可能把本地修改当作安装摘要；无法判定时宁可保留。
      if (managed && currentHash !== source.sha256)
        await writeFile(target, await source.load(), { mode: 0o644, signal })
      const owner = managed ? 'source' : 'workspace'
      if (
        previous?.owner !== owner ||
        previous.deleted ||
        previous.sha256 !== source.sha256 ||
        previous.version !== source.version ||
        previous.source !== source.type
      ) {
        state.scripts[source.name] = {
          source: source.type,
          version: source.version,
          sha256: source.sha256,
          owner,
        }
        changed = true
      }
    } else if (previous?.deleted) {
      // 模型删过，继续尊重删除。
    } else if (previous) {
      previous.deleted = true
      changed = true
    } else {
      await writeFile(target, await source.load(), { mode: 0o644, signal })
      state.scripts[source.name] = {
        owner: 'source',
        source: source.type,
        version: source.version,
        sha256: source.sha256,
      }
      changed = true
    }
  }

  if (changed)
    await writeFile(statePath, JSON.stringify(state, null, 2) + '\n', { mode: 0o600, signal })

  signal?.throwIfAborted()
  const names = (await readdir(scriptsDirectory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => entry.name)
    .sort()
  return Promise.all(
    names.map(async (name) => {
      const source = sources.get(name)
      const documentationPath = join(scriptsDirectory, name)
      const content = await readFile(documentationPath, 'utf8')
      const summary = scriptSummary(content) ?? source?.description
      const preload = source?.preload || /^\/\/ @preload\s*(?:\r?\n|$)/u.test(content)
      return {
        module: './scripts/' + name,
        documentationPath,
        exports: scriptExports(content),
        ...(summary ? { summary } : {}),
        ...(preload ? { preload: true } : {}),
        ...(preload && includePreloadedSource ? { source: content } : {}),
      }
    })
  )
}
