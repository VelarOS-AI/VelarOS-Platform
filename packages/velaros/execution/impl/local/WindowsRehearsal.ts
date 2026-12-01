import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { copyFile, cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'

import { AppError } from '@velaros-ai/core/error'
import type { CommandSpec } from '@velaros-ai/core/platform/contracts'

import { ShellErrorCodes } from '../../contract/constants.js'
import type { PreparedShellCommand } from '../../types/local.js'
import { buildOwnedProcessSpec, getProcessHostPath } from '../../utils/process.js'
import { readWindowsEnv } from '../../utils/shells.js'
import { ShellTuning } from '../../utils/tuning.js'

/** 准备并释放 Windows 演练的 AppContainer 约束。 */
export interface WindowsRehearsalApi {
  /** 为隔离环境准备 Node 与 npm 的受管副本。 */
  environment(base: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv>
  /** 为命令附加原生进程所有权与沙箱证据。 */
  confine(spec: CommandSpec): Pick<PreparedShellCommand, 'spec' | 'ownership' | 'evidence'>
  /** 回收本次演练的 AppContainer 配置。 */
  dispose(): Promise<void>
}

/** 以当前用户的独立 AppContainer 启动演练命令，并沿用原生宿主的 Job 回收。 */
export class WindowsRehearsal implements WindowsRehearsalApi {
  private readonly host: string
  private readonly profile: string
  private tools?: Promise<string | undefined>

  public constructor(
    private readonly root: string,
    private readonly tempDir: string,
    private readonly network: boolean
  ) {
    const host = getProcessHostPath({ platform: 'win32', preferBundled: true })
    if (!host)
      throw new AppError(
        ShellErrorCodes.processConfinementUnavailable,
        'Windows 演练沙箱需要随平台发布的原生进程宿主。'
      )
    this.host = host
    const digest = createHash('sha256').update(realpathSync(root)).digest('hex')
    this.profile = `VelarOS.rehearsal.${digest.slice(0, 32)}`
    const failure = this.control(['--prepare-rehearsal', this.profile, root, tempDir])
    if (failure)
      throw new AppError(
        ShellErrorCodes.processConfinementUnavailable,
        `Windows AppContainer 初始化失败：${failure}`
      )
  }

  public async environment(base: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
    const path = readWindowsEnv(base, 'PATH') ?? ''
    this.tools ??= this.stageTools(path).catch((error: unknown) => {
      this.tools = undefined
      throw error
    })
    const tools = await this.tools
    if (!tools) return base
    const nodeOptions = readWindowsEnv(base, 'NODE_OPTIONS')
    return {
      ...Object.fromEntries(
        Object.entries(base).filter(
          ([name]) => !['PATH', 'NODE_OPTIONS'].includes(name.toUpperCase())
        )
      ),
      PATH: `${tools};${path}`,
      // Node 的模块路径解析不能逐层访问沙箱范围外的祖先目录。
      NODE_OPTIONS: [nodeOptions, '--preserve-symlinks --preserve-symlinks-main']
        .filter(Boolean)
        .join(' '),
      npm_config_cache: join(this.tempDir, 'npm-cache'),
    }
  }

  public confine(spec: CommandSpec): Pick<PreparedShellCommand, 'spec' | 'ownership' | 'evidence'> {
    const owned = buildOwnedProcessSpec(spec, {
      platform: 'win32',
      hostPath: this.host,
      rehearsal: { profile: this.profile, network: this.network },
    })
    if (!owned.ownership.parentDeathCleanup)
      throw new AppError(
        ShellErrorCodes.processConfinementUnavailable,
        'Windows 原生进程宿主已不可用，演练未启动。'
      )
    return {
      ...owned,
      evidence: {
        mode: 'workspace-write',
        enforcement: 'full',
        backend: 'host',
        reason: 'windows-appcontainer',
        writableRoots: [this.root, this.tempDir],
      },
    }
  }

  public async dispose(): Promise<void> {
    const tools = await this.tools
    if (tools) await rm(tools, { recursive: true, force: true })
    const failure = this.control(['--dispose-rehearsal', this.profile])
    if (failure) throw new AppError('UNAVAILABLE', `Windows AppContainer 回收失败：${failure}`)
  }

  /** AppContainer 不读取用户的程序目录，把标准 Node/npm 放在沙箱临时区。 */
  private async stageTools(path: string): Promise<string | undefined> {
    const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
    const executable = [
      resources
        ? join(
            resources,
            'app.asar.unpacked',
            'node_modules',
            `node-win-${process.arch}`,
            'bin',
            'node.exe'
          )
        : undefined,
      basename(process.execPath).toLowerCase() === 'node.exe' ? process.execPath : undefined,
      ...path
        .split(';')
        .filter(isAbsolute)
        .map((entry) => join(entry, 'node.exe')),
    ].find((candidate) => candidate && existsSync(candidate))
    if (!executable) return undefined
    const npm = [
      resources ? join(resources, 'node-runtime', 'node_modules', 'npm') : undefined,
      join(dirname(executable), 'node_modules', 'npm'),
    ].find((candidate) => candidate && existsSync(join(candidate, 'bin', 'npm-cli.js')))
    const directory = await mkdtemp(join(this.tempDir, 'tools-'))
    try {
      await copyFile(executable, join(directory, 'node.exe'))
      if (npm) {
        await cp(realpathSync(npm), join(directory, 'npm'), { recursive: true })
        await writeFile(
          join(directory, 'npm.cmd'),
          '@echo off\r\n"%~dp0node.exe" "%~dp0npm\\bin\\npm-cli.js" %*\r\n'
        )
      }
      return directory
    } catch (error) {
      await rm(directory, { recursive: true, force: true })
      throw error
    }
  }

  private control(args: string[]): string | undefined {
    const result = spawnSync(this.host, args, {
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: ShellTuning.nativeHostControlTimeoutMs,
    })
    if (result.status === 0) return undefined
    return result.error?.message ?? (result.stderr?.trim() || `exit ${result.status}`)
  }
}
