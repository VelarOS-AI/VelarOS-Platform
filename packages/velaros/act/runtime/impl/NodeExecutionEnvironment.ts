import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'

import { AppError } from '@velaros-ai/core/error'
import type {
  NodeCodeRunnerOptions,
  NodeProcessRequest,
  NodeProcessResult,
} from '@velaros-ai/script'
import { NodeEnvironmentVariables, nodeExecutable, NodeExecutionLimits } from '@velaros-ai/script'

import type { NpmClientApi } from '../../../execution/contract/provides.js'
import type { ShellRunCommandHooks } from '../../../execution/contract/requires.js'
import { createNpmClient } from '../../../execution/local.js'
import type { ShellRunCommandOptions } from '../../../execution/types/shell-command.js'
import type { NodeExecutionEnvironmentOptions } from '../contract/requires.js'
import {
  resolveInterpreters,
  PythonEntry,
  processFailed,
  stageFailure,
} from '../utils/interpreters.js'

/** 标准 Node 执行适配器，统一接入进程权限、环境与回收。 */
export interface NodeExecutionEnvironmentApi {
  /** npm 安装查询沿用同一宿主执行策略。 */
  readonly npm?: NpmClientApi
  /** 本宿主发现且允许使用 Python 3。 */
  readonly python: boolean
  /** 额外的文件型语言名，存在时可用 pipe。 */
  readonly interpreters?: readonly string[]
  /** 标准进程的工作目录。 */
  readonly cwd: string
  /** 本次执行的归档父目录。 */
  readonly directory: string
  /** 独立 Node 可读取的默认 npm 依赖根目录。 */
  readonly packageDirectory?: string
  /** 会话使用的不可变依赖环境。 */
  readonly runtime?: NodeCodeRunnerOptions['runtime']
  /** 宿主注册的会话脚本及预加载策略。 */
  readonly scripts?: NodeCodeRunnerOptions['scripts']
  /** 与项目隔离的持久会话脚本目录。 */
  readonly scriptWorkspace?: NodeCodeRunnerOptions['scriptWorkspace']
  /** 宿主在进程计时开始前审批。 */
  readonly authorize: NodeCodeRunnerOptions['authorize']
  /** 转发同一宿主的只读后端检测，不以普通执行口代替。 */
  readonly observationSupport: NonNullable<NodeCodeRunnerOptions['observationSupport']>
  /** 经命令宿主派发并等待完整的进程收束。 */
  execute(
    request: NodeProcessRequest,
    onOutput: (text: string, stream?: 'stdout' | 'stderr' | 'combined') => void,
    signal: AbortSignal
  ): Promise<NodeProcessResult>
}

/** 使用统一执行宿主管理沙箱、环境、取消与进程树。 */
class NodeExecutionEnvironment implements NodeExecutionEnvironmentApi {
  public readonly npm?: NpmClientApi
  public readonly python: boolean
  public readonly interpreters?: readonly string[]
  private readonly resolved: ReturnType<typeof resolveInterpreters>
  public readonly cwd: string
  public readonly directory: string
  public readonly packageDirectory?: string
  public readonly runtime?: NodeCodeRunnerOptions['runtime']
  public readonly scripts?: NodeCodeRunnerOptions['scripts']
  public readonly scriptWorkspace?: NodeCodeRunnerOptions['scriptWorkspace']
  public readonly authorize: NodeCodeRunnerOptions['authorize']
  public readonly observationSupport: NonNullable<NodeCodeRunnerOptions['observationSupport']>

  public constructor(private readonly options: NodeExecutionEnvironmentOptions) {
    this.resolved = resolveInterpreters(options)
    this.python = Boolean(this.resolved.python)
    if (options.interpreters !== false)
      this.interpreters = Object.freeze([...this.resolved.files.keys()])
    this.cwd = options.cwd
    this.directory = options.directory
    this.packageDirectory = options.packageDirectory
    this.runtime = options.runtime
    this.scripts = options.scripts
    this.scriptWorkspace = options.scriptWorkspace
    this.authorize = options.authorize
    this.observationSupport = () =>
      options.host.runObservationCommand
        ? (options.host.observationSupport?.() ?? {
            available: false,
            reason: '宿主未声明只读程序约束支持',
          })
        : { available: false, reason: '宿主没有提供只读进程执行口' }
    const executable = options.executable ?? nodeExecutable.resolve()
    const bundledNpm =
      options.packageDirectory && join(options.packageDirectory, 'node_modules/npm/bin/npm-cli.js')
    if (executable)
      this.npm = createNpmClient({
        executable,
        npmCli: options.npmCli ?? (bundledNpm && existsSync(bundledNpm) ? bundledNpm : undefined),
        cacheDirectory: options.npmCacheDirectory ?? join(options.directory, 'npm-cache'),
        host: options.host,
        environment: options.environment,
      })
  }

  public async execute(
    request: NodeProcessRequest,
    onOutput: (text: string, stream?: 'stdout' | 'stderr' | 'combined') => void,
    signal: AbortSignal
  ): Promise<NodeProcessResult> {
    signal.throwIfAborted()
    const language = request.language ?? 'node'
    const pipe = request.pipe ?? []
    if (request.pipe && (!this.interpreters || request.mode === 'observe'))
      throw new AppError('VALIDATION', '当前环境不支持 pipe')
    if (request.mode === 'observe' && language !== 'node')
      throw new AppError('VALIDATION', '仅 Node 支持观察')
    // 先解析全链，避免后续命令不可用时先执行了前一步。
    const stages = [{ language, code: request.source }, ...pipe].map((step) => {
      const runtime =
        step.language === 'node'
          ? {
              file: this.options.executable ?? nodeExecutable.resolve(),
              args: ['--max-old-space-size=512'],
              extension: 'mjs',
            }
          : step.language === 'python'
            ? { file: this.resolved.python, args: ['-X', 'utf8', '-u'], extension: 'py' }
            : this.resolved.files.get(step.language)
      if (!runtime?.file) throw new AppError('UNAVAILABLE', `宿主未配置 ${step.language}`)
      return { ...step, ...runtime, file: runtime.file }
    })
    let stdin = request.bootstrap ?? request.source
    for (const [index, stage] of stages.entries()) {
      signal.throwIfAborted()
      const entry = index === 0 && (language === 'node' || language === 'python')
      const last = index === pipe.length
      let directory: string | undefined
      try {
        const current: NodeProcessRequest = entry
          ? request
          : {
              cwd: request.cwd,
              sessionId: request.sessionId,
              executionId: request.executionId,
              source: stage.code,
              binDirectories: request.binDirectories,
              language: stage.language,
              environment: {},
              mode: 'execute',
            }
        let command = { file: stage.file, args: [...stage.args] }
        if (entry) {
          if (language === 'python' && !request.bootstrap)
            throw new AppError('VALIDATION', 'Python 仅接受已准备的一次性程序')
          command.args.push(
            ...(language === 'python'
              ? ['-c', PythonEntry]
              : request.entrypoint
                ? [request.entrypoint]
                : ['--input-type=module'])
          )
        } else {
          directory = await mkdtemp(join(this.directory, 'stage-'))
          const path = join(directory, `main.${stage.extension}`)
          await writeFile(path, stage.code, { mode: 0o600, flag: 'wx', signal })
          command.args.push(path)
          if ('compile' in stage && stage.compile) {
            const file = join(directory, process.platform === 'win32' ? 'main.exe' : 'main')
            command.args.push('-o', file)
            const compiled = await this.launch(current, command, '', onOutput, signal)
            if (compiled.cleanupIncomplete) directory = undefined
            if (processFailed(compiled))
              return stageFailure(
                compiled,
                index,
                stages.length,
                stage.language,
                '编译失败',
                onOutput
              )
            command = { file, args: [] }
          }
        }
        const result = await this.launch(
          current,
          command,
          current.entrypoint ? undefined : stdin,
          onOutput,
          signal
        )
        const failed = processFailed(result)
        if (result.cleanupIncomplete) directory = undefined
        if (pipe.length && (failed || (!last && result.truncated))) {
          const reason = failed ? '执行失败' : '中间输出已截断，请用文件传递大数据'
          return stageFailure(result, index, stages.length, stage.language, reason, onOutput)
        }
        if (last) return result
        stdin = result.stdout
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true })
      }
    }
    throw new AppError('INVARIANT', '缺少执行程序')
  }

  private async launch(
    request: NodeProcessRequest,
    nativeCommand: { file: string; args: string[] },
    stdin: string | undefined,
    onOutput: (text: string, stream?: 'stdout' | 'stderr' | 'combined') => void,
    signal: AbortSignal
  ): Promise<NodeProcessResult> {
    signal.throwIfAborted()
    const executable = nativeCommand.file
    const python = request.language === 'python'
    const environment = { ...this.options.environment, ...request.environment }
    environment.PATH = [
      dirname(executable),
      ...(request.binDirectories ?? []),
      environment.PATH ?? process.env.PATH,
    ]
      .filter(Boolean)
      .join(delimiter)
    if (request.preload)
      environment.NODE_OPTIONS =
        `${environment.NODE_OPTIONS ?? process.env.NODE_OPTIONS ?? ''} --import ${JSON.stringify(request.preload)}`.trim()
    const command = python
      ? 'Python 3'
      : (request.language ?? 'node') === 'node'
        ? 'Node.js'
        : request.language!
    const options: ShellRunCommandOptions & ShellRunCommandHooks = {
      cwd: request.cwd,
      sessionId: request.sessionId,
      stdin,
      timeoutMs: null,
      maxOutputChars: NodeExecutionLimits.previewChars,
      environment,
      ipcSocket: request.environment[NodeEnvironmentVariables.socket.name],
      outputFile: request.environment[NodeEnvironmentVariables.output.name],
      scriptWorkspace: request.mode === 'observe' ? undefined : request.scriptWorkspace,
      onOutput: (text, stream) => {
        onOutput(text, stream)
        if (request.sessionId && request.executionId)
          this.options.output?.({
            sessionId: request.sessionId,
            executionId: request.executionId,
            invocationId: `${request.executionId}:exec`,
            text,
            stream,
          })
      },
      nativeCommand,
    }
    if (request.mode === 'observe' && !this.options.host.runObservationCommand)
      throw new AppError('UNAVAILABLE', '宿主没有提供只读进程执行口')
    const result =
      request.mode === 'observe'
        ? await this.options.host.runObservationCommand!(command, options, signal)
        : await this.options.host.runCommand(command, options, false, signal)
    return {
      exitCode: result.exitCode,
      signal: result.signal,
      stdout: result.stdout,
      stderr: result.stderr,
      aborted: result.aborted,
      timedOut: result.timedOut,
      cleanupIncomplete: result.cleanupIncomplete,
      truncated: result.truncated,
      confinement: result.confinement,
    }
  }
}

/** 创建标准 Node 执行环境，权限范围由宿主批准。 */
export function createNodeExecutionEnvironment(
  options: NodeExecutionEnvironmentOptions
): NodeExecutionEnvironmentApi {
  return new NodeExecutionEnvironment(options)
}
