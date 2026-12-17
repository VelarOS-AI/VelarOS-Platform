import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
  source: 'builtin'
  version: number
  sha256: string
  deleted?: boolean
}

interface WorkspaceState {
  version: 1
  scripts: Record<string, WorkspaceScriptState>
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
    if (parsed && typeof parsed === 'object' && parsed.scripts && typeof parsed.scripts === 'object')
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
}

/**
 * 把内置脚本同步到会话工作区 `./scripts/`：缺失时写入；模型未修改过的内置脚本随版本刷新；
 * 模型修改或删除过的保留模型选择，不覆盖。返回该会话当前可导入的全部脚本。
 */
/** 从脚本头部注释提取一行用途；无注释时不强制。 */
async function scriptSummary(path: string): Promise<string | undefined> {
  try {
    const head = (await readFile(path, 'utf8')).slice(0, 2048)
    const block = /^\s*\/\*+[\s\S]*?\*\//u.exec(head)?.[0]
    const line = block
      ? block
          .replace(/^\s*\/\*+|\*\/\s*$/gu, '')
          .split('\n')
          .map((item) => item.replace(/^\s*\*+\s?/u, '').trim())
          .find(Boolean)
      : /^\s*\/\/(.+)$/mu.exec(head)?.[1]?.trim()
    return line ? line.slice(0, 160) : undefined
  } catch {
    return undefined
  }
}

export async function syncWorkspaceScripts(
  cwd: string,
  signal?: AbortSignal
): Promise<readonly WorkspaceScriptEntry[]> {
  const scriptsDirectory = join(cwd, ScriptsDirectory)
  const statePath = join(cwd, StateDirectory, StateFileName)
  await mkdir(scriptsDirectory, { recursive: true, mode: 0o755 })
  await mkdir(dirname(statePath), { recursive: true, mode: 0o755 })
  const manifest = await readManifest()
  const state = await readState(statePath)
  let changed = false

  for (const script of manifest.scripts) {
    signal?.throwIfAborted()
    const target = join(scriptsDirectory, script.name)
    const previous = state.scripts[script.name]
    if (await exists(target)) {
      const current = await readFile(target)
      const currentHash = sha256(current)
      if (previous?.deleted) {
        // 模型删掉后又自己创建了同名文件：归模型所有。
        delete previous.deleted
        previous.sha256 = currentHash
        previous.version = script.version
        changed = true
      } else if (previous) {
        if (previous.sha256 === currentHash && currentHash !== script.sha256) {
          // 模型未修改过：跟随平台刷新。
          const content = await readFile(join(resourcesDirectory(), script.name))
          await writeFile(target, content, { mode: 0o644, signal })
          state.scripts[script.name] = {
            source: 'builtin',
            version: script.version,
            sha256: script.sha256,
          }
          changed = true
        } else if (previous.sha256 !== currentHash && currentHash !== script.sha256) {
          // 模型改过：保留模型版本，之后不再覆盖。
          previous.sha256 = currentHash
          changed = true
        }
      } else if (currentHash === script.sha256) {
        state.scripts[script.name] = {
          source: 'builtin',
          version: script.version,
          sha256: script.sha256,
        }
        changed = true
      } else {
        state.scripts[script.name] = {
          source: 'builtin',
          version: script.version,
          sha256: currentHash,
        }
        changed = true
      }
    } else if (previous?.deleted) {
      // 模型删过，继续尊重删除。
    } else if (previous) {
      previous.deleted = true
      changed = true
    } else {
      const content = await readFile(join(resourcesDirectory(), script.name))
      await writeFile(target, content, { mode: 0o644, signal })
      state.scripts[script.name] = {
        source: 'builtin',
        version: script.version,
        sha256: script.sha256,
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
  const descriptions = new Map(manifest.scripts.map((entry) => [entry.name, entry.description]))
  return Promise.all(
    names.map(async (name) => {
      const summary = descriptions.get(name) ?? (await scriptSummary(join(scriptsDirectory, name)))
      return {
        module: './scripts/' + name,
        documentationPath: join(scriptsDirectory, name),
        ...(summary ? { summary } : {}),
      }
    })
  )
}

