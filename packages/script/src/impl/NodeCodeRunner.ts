import { randomBytes, randomUUID } from 'node:crypto'
import { closeSync, openSync, writeSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { NodeProcessRequest } from '../types/script.js'
import type { Socket } from 'node:net'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  isArray,
  isEmpty,
  isPlainObject,
  isString,
  isUndefined,
  Log,
  optionalWhen,
  stringifyPretty,
} from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import { type TimerLease, TimerScope } from '@velaros-ai/core/utils/TimerScope'
import { OperationLimits } from '@velaros-ai/kernel'

import {
  CodeSurfaceLimits,
  NodeExecutionLimits,
  ScriptOutputLimits,
} from '../contract/constants.js'
import type {
  CodeRunnerApi,
  NodeCodeRunnerOptions,
  NodeRuntimeLease,
} from '../contract/requires.js'
import type { CodeRunDispatch, CodeRunOutcome, CodeRunRequest } from '../types/runner.js'
import { CodeSurfaceTuning } from '../utils/tuning.js'
import { shapeExecutionStop, shapeOperationFailure } from '../utils/capability-failure.js'
import {
  nodeCapabilityBridge,
  nodeCapabilityClient,
  nodeCapabilityDocumentation,
} from '../utils/node-client.js'
import { explainDevFailure } from '../utils/diagnostics.js'
import { pythonBindings, unavailableLanguage } from '../utils/python.js'
import { nodeProgramSource } from '../utils/node-program.js'
import { syncWorkspaceScripts as synchronize } from '../utils/workspace-scripts.js'
import type { WorkspaceScriptEntry, WorkspaceScript } from '../types/environment.js'

/** 按来源版本刷新会话脚本，保留本地修改和删除。 */
export function syncWorkspaceScripts(
  cwd: string,
  signal?: AbortSignal,
  registered?: readonly WorkspaceScript[],
  includePreloadedSource: boolean = false
): Promise<readonly WorkspaceScriptEntry[]> {
  return synchronize(cwd, signal, registered, includePreloadedSource)
}
import { createOutputCollector, validateOutputOptions } from '../utils/output-capture.js'
import {
  describeChildExit,
  readChildProcessDiagnostic,
  pythonFailureHint,
} from '../utils/process-error.js'

import { nodeRuntimePackages } from './NodeRuntimePackages.js'

/** 标准 Node 工厂始终提供宿主只读支持查询；自定义运行器仍可省略该端口。 */
export interface NodeCodeRunnerApi extends CodeRunnerApi {
  /** 每次读取宿主当前支持状态及原因，不缓存结果或推测操作系统能力。 */
  observationSupport(): ReturnType<NonNullable<CodeRunnerApi['observationSupport']>>
}

/** 一次标准 Node 程序；宿主端口承担操作系统权限与进程树所有权。 */
class NodeCodeRunner implements NodeCodeRunnerApi {
  public readonly environment = 'node' as const

  private readonly capabilityDocumentation = new Map<
    string,
    {
      declarations: string
      operations: readonly string[]
      publicModule?: string
      publicMember?: string
      result: ReturnType<typeof nodeCapabilityDocumentation>
    }
  >()

  public readonly python: boolean
  public readonly interpreters?: readonly string[]
  public constructor(private readonly options: NodeCodeRunnerOptions) {
    this.python = options.python === true
    this.interpreters = options.interpreters
  }

  public get cwd(): string {
    return this.options.cwd
  }

  public observationSupport(): ReturnType<NonNullable<CodeRunnerApi['observationSupport']>> {
    return (
      this.options.observationSupport?.() ?? {
        available: false,
        reason: 'The host does not support read-only execution.',
      }
    )
  }

  private workspaceScripts(signal?: AbortSignal) {
    return syncWorkspaceScripts(
      this.options.scriptWorkspace ?? this.cwd,
      signal,
      this.options.scripts
    )
  }

  private documentation(
    declarations: string,
    namespace: string,
    operations: readonly string[],
    publicEntry?: { module: string; member: string }
  ): ReturnType<typeof nodeCapabilityDocumentation> {
    const previous = this.capabilityDocumentation.get(namespace)
    if (
      previous?.declarations === declarations &&
      previous.publicModule === publicEntry?.module &&
      previous.publicMember === publicEntry?.member &&
      previous.operations.length === operations.length &&
      previous.operations.every((name, index) => name === operations[index])
    )
      return previous.result

    const result = nodeCapabilityDocumentation(declarations, namespace, operations, publicEntry)
    // 复用纯文本投影，进程的文件与可调用操作仍按本次请求创建。
    this.capabilityDocumentation.set(namespace, {
      declarations,
      operations: [...operations],
      publicModule: publicEntry?.module,
      publicMember: publicEntry?.member,
      result,
    })
    return result
  }

  public async run(
    request: CodeRunRequest,
    dispatch: CodeRunDispatch,
    onLog: (text: string, stream?: 'stdout' | 'stderr' | 'combined') => void,
    signal?: AbortSignal,
    onDecision?: (event: {
      readonly handoff: boolean
      readonly state?: unknown
      readonly data?: unknown
    }) => void
  ): Promise<CodeRunOutcome> {
    const failure = (code: string, message: string): CodeRunOutcome => ({
      ok: false,
      logs: [],
      error: { code, message },
    })
    const language = request.language ?? 'node'
    const external = language !== 'node'
    // 入口和服务端使用同一份本次授权。后续 pipe 步骤不获得 socket 或凭证。
    const bindings = language === 'python' ? pythonBindings(request) : undefined
    const bridgeEnabled = !external || Boolean(bindings?.length)
    if (
      request.pipe &&
      (!this.interpreters ||
        request.mode === 'observe' ||
        !request.pipe.length ||
        request.pipe.length > CodeSurfaceLimits.pipeSteps)
    )
      return failure('VALIDATION', 'Unsupported pipe for this execution.')
    for (const name of [language, ...(request.pipe ?? []).map((step) => step.language)]) {
      if (name !== 'node' && !(name === 'python' ? this.python : this.interpreters?.includes(name)))
        return failure('UNAVAILABLE', unavailableLanguage(name, this))
    }
    if (
      external &&
      (request.mode === 'observe' || Object.keys(request.modules).length || request.path)
    )
      return failure(
        'VALIDATION',
        'Non-Node programs cannot use JavaScript modules or persistent execution.'
      )
    if (signal?.aborted) {
      const stopped = shapeExecutionStop(signal.reason)
      return failure(stopped.code, stopped.message)
    }
    if (!Number.isFinite(request.timeoutMs) || request.timeoutMs <= 0)
      return failure('TIMEOUT', 'A finite timeout is required.')
    const controller = new AbortController()
    const cancel = () => controller.abort(signal?.reason)
    signal?.addEventListener('abort', cancel, { once: true })
    let directory: string | undefined
    let runtimeLease: NodeRuntimeLease | undefined
    let processStarted = false
    let processSettled = false
    let socketDirectory: string | undefined
    let log: number | undefined
    let logBytes = 0
    const logLimit =
      request.mode === 'observe'
        ? OperationLimits.observationChars * 4
        : NodeExecutionLimits.logBytes
    let logTruncated = false
    const timers = new TimerScope({ name: 'NodeCodeRunner' })
    let timer: Optional<TimerLease>
    let remaining = request.timeoutMs
    let started = 0
    let holds = 0
    let stopping = false
    let timedOut = false
    let calls = 0
    const transfer = new AbortController()
    let terminal: { handoff: true; state: unknown; data: unknown } | undefined
    let drained: (() => void) | undefined
    let dispatchFailed = false
    let updates = 0
    const pending = new Set<number>()
    let pendingAtStop: number[] | undefined
    controller.signal.addEventListener(
      'abort',
      () => {
        pendingAtStop ??= [...pending]
      },
      { once: true }
    )
    const output = createOutputCollector(ScriptOutputLimits, validateOutputOptions, () => {})
    let value: unknown
    let programError: CodeRunOutcome['error']
    let outputFile: string | undefined
    let packageCatalog: string | undefined
    let packagesPublished = false
    const outputIssues: string[] = []
    const collectOutput = async () => {
      if (!outputFile) return
      if ((await stat(outputFile)).size > NodeExecutionLimits.outputBytes)
        throw new AppError('TOO_LARGE', 'Structured output exceeded the capture limit.')
      for (const line of (await readFile(outputFile, 'utf8')).split('\n').filter(Boolean)) {
        const event = JSON.parse(line)
        if (event.config) output.output.configure(event.config)
        if (event.block) output.output(event.block.value, event.block.options)
        if (event.issue) {
          outputIssues.push(String(event.issue))
          programError = { code: 'PROGRAM_ERROR', message: String(event.issue) }
        }
      }
    }
    const arm = () => {
      if (stopping || controller.signal.aborted) return
      started = performance.now()
      timer = timers.after(Math.max(0, remaining), () => {
        timedOut = true
        controller.abort(
          new AppError('TIMEOUT', `Node execution timed out after ${request.timeoutMs} ms.`)
        )
      })
    }
    const holdClock = () => {
      if (holds++ === 0) {
        timer?.cancel()
        remaining -= performance.now() - started
      }
      let released = false
      return () => {
        if (released) return
        released = true
        if (--holds === 0) arm()
      }
    }
    const token = randomBytes(32).toString('hex')
    const server = createServer((incoming, response) => {
      const reply = (status: number, value: unknown) => {
        if (response.destroyed || response.writableEnded) return
        const body = JSON.stringify(value)
        if (Buffer.byteLength(body) > NodeExecutionLimits.responseBytes) {
          response.writeHead(413, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({
              error: { code: 'LIMIT', message: 'Response too large. Narrow the query.' },
            })
          )
        } else {
          response.writeHead(status, { 'content-type': 'application/json' })
          response.end(body)
        }
      }
      if (
        incoming.method !== 'POST' ||
        (external && incoming.url !== '/') ||
        !['/', '/result', '/packages', '/decision'].includes(incoming.url ?? '') ||
        (incoming.url === '/packages' && packagesPublished) ||
        incoming.headers.authorization !== `Bearer ${token}`
      ) {
        reply(403, {
          error: { code: 'PERMISSION', message: 'Bridge access denied for this execution.' },
        })
        incoming.resume()
        return
      }
      if (stopping || controller.signal.aborted) {
        reply(409, { error: shapeExecutionStop(controller.signal.reason) })
        incoming.resume()
        return
      }
      if (incoming.url === '/packages') packagesPublished = true
      if (incoming.url === '/' && (++calls > NodeExecutionLimits.calls || pending.size >= 32)) {
        reply(429, { error: { code: 'LIMIT', message: 'Call budget exceeded.' } })
        incoming.resume()
        return
      }
      const callId = calls
      let body = ''
      let bytes = 0
      incoming.setEncoding('utf8')
      incoming.on('error', () => response.destroy())
      incoming.on('data', (chunk: string) => {
        bytes += Buffer.byteLength(chunk)
        if (bytes > NodeExecutionLimits.requestBytes) {
          reply(413, {
            error: { code: 'LIMIT', message: 'Arguments exceed the transport budget.' },
          })
          incoming.destroy()
        } else body += chunk
      })
      incoming.on('end', () => {
        if (response.writableEnded) return
        if (stopping || controller.signal.aborted) {
          reply(409, { error: shapeExecutionStop(controller.signal.reason) })
          return
        }
        let input: unknown
        try {
          input = JSON.parse(body)
        } catch {
          reply(400, { error: { code: 'VALIDATION', message: 'Expected a JSON request.' } })
          return
        }
        if (incoming.url === '/decision') {
          if (request.mode !== 'execute' || !onDecision) {
            reply(403, {
              error: { code: 'PERMISSION', message: 'Status updates require a model execution.' },
            })
            return
          }
          if (
            !isPlainObject(input) ||
            typeof input.handoff !== 'boolean' ||
            body.length > NodeExecutionLimits.decisionChars ||
            (!input.handoff &&
              (!Object.hasOwn(input, 'state') || ++updates > NodeExecutionLimits.decisionUpdates))
          ) {
            reply(400, {
              error: { code: 'LIMIT', message: 'Invalid or oversized execution status.' },
            })
            return
          }
          if (input.handoff) {
            // 先封锁连接和已收首部但未读完的请求。只停止进程，不取消在途宿主操作。
            stopping = true
            timer?.cancel()
            terminal = { handoff: true, state: input.state, data: input.data }
            transfer.abort('SIGKILL')
            return
          }
          try {
            onDecision({ handoff: false, state: input.state })
            reply(200, {})
          } catch (error) {
            reply(400, { error: shapeOperationFailure(error) })
          }
          return
        }
        if (incoming.url !== '/' && isPlainObject(input)) {
          if (incoming.url === '/packages' && packageCatalog) {
            const path = packageCatalog
            // 子进程只发现实际依赖；内部目录由宿主写入，观察进程仍保持只读权限。
            void readFile(path, 'utf8')
              .then(async (body) => {
                const catalog = JSON.parse(body)
                if (
                  !isArray(input.packages) ||
                  input.packages.length !== catalog.packages.length ||
                  input.packages.some(
                    (pkg, index) => !isPlainObject(pkg) || pkg.name !== catalog.packages[index].name
                  )
                )
                  throw new AppError('VALIDATION', 'Package directory does not match the runtime.')
                const execution = input.execution
                if (
                  !isPlainObject(execution) ||
                  !['node', 'executable', 'platform', 'arch', 'cwd'].every((key) =>
                    isString(execution[key])
                  ) ||
                  !isArray(execution.path) ||
                  !execution.path.every(isString)
                )
                  throw new AppError('VALIDATION', 'Missing Node identity or executable path.')
                await writeFile(
                  path,
                  stringifyPretty({
                    ...catalog,
                    packages: input.packages,
                    execution: {
                      node: execution.node,
                      executable: execution.executable,
                      platform: execution.platform,
                      arch: execution.arch,
                      cwd: execution.cwd,
                      path: execution.path,
                    },
                  })
                )
                reply(200, {})
              })
              .catch((cause: unknown) => reply(400, { error: shapeOperationFailure(cause) }))
            return
          }
          try {
            if (incoming.url === '/result') {
              if (JSON.stringify(input).length > ScriptOutputLimits.rawChars)
                throw new AppError('TOO_LARGE', 'Return value exceeded the archive limit.')
              value = input.value
              if (isPlainObject(input.error))
                programError = {
                  code: String(input.error.code),
                  message: explainDevFailure(String(input.error.code), String(input.error.message)),
                  line: optionalWhen(
                    Number.isSafeInteger(input.error.line),
                    Number(input.error.line)
                  ),
                }
            }
            reply(200, {})
          } catch (error) {
            programError = shapeOperationFailure(error)
            reply(400, { error: programError })
          }
          return
        }
        if (
          !isPlainObject(input) ||
          !isString(input.namespace) ||
          !isString(input.operation) ||
          (external &&
            !bindings?.some(
              (item) =>
                item.namespace === input.namespace &&
                item.operations.some((name) => name === input.operation)
            )) ||
          !Object.hasOwn(request.operations, input.namespace) ||
          !request.operations[input.namespace]!.includes(input.operation)
        ) {
          reply(403, {
            error: { code: 'PERMISSION', message: 'Operation not authorized in this session.' },
          })
          return
        }
        pending.add(callId)
        void dispatch(
          { callId, namespace: input.namespace, operation: input.operation, input: input.input },
          holdClock
        )
          .then(
            (value) => reply(200, value),
            (error) => {
              dispatchFailed = true
              reply(500, { error: { code: 'OPERATION_FAILED', message: String(error) } })
            }
          )
          .finally(() => {
            pending.delete(callId)
            if (!pending.size) drained?.()
          })
      })
    })
    server.requestTimeout = 30_000
    server.headersTimeout = 10_000
    server.maxConnections = 64
    // Bun 的 HTTP 监听暂不支持 Windows 管道；net 接受连接，HTTP 解析、鉴权与响应仍走同一个 server。
    const pipeConnections = new Set<Socket>()
    const pipeServer =
      process.platform === 'win32' && process.versions.bun && server.listenerCount('connection') > 0
        ? createNetServer((connection) => {
            pipeConnections.add(connection)
            connection.once('close', () => pipeConnections.delete(connection))
            server.emit('connection', connection)
          })
        : undefined
    const listener = pipeServer ?? server
    listener.maxConnections = 64
    try {
      if (bridgeEnabled && process.platform === 'win32' && process.versions.bun && !pipeServer)
        throw new AppError(
          'UNAVAILABLE',
          'This Bun runtime does not support HTTP over local named pipes. Use Node or a compatible Bun runtime.'
        )
      controller.signal.throwIfAborted()
      // 准备不使用运行期的停表时钟；控制调用取消后不得继续生成整份能力目录。
      const preparation = timers.after(
        Math.min(request.timeoutMs, CodeSurfaceLimits.timeoutMs),
        () => {
          timedOut = true
          controller.abort(new AppError('TIMEOUT', 'Node setup timed out.'))
        }
      )
      if (!external) runtimeLease = await this.options.acquireRuntime?.(controller.signal)
      controller.signal.throwIfAborted()
      await mkdir(this.options.directory, { recursive: true, mode: 0o700 })
      controller.signal.throwIfAborted()
      directory = await realpath(
        await mkdtemp(join(this.options.directory, external ? 'external-' : 'node-'))
      )
      controller.signal.throwIfAborted()
      const logPath = join(directory, 'output.log')
      log = openSync(logPath, 'wx', 0o600)
      controller.signal.throwIfAborted()
      let socket = ''
      if (bridgeEnabled) {
        socket =
          process.platform === 'win32'
            ? `\\\\.\\pipe\\velaros-node-${randomUUID()}`
            : join(
                (socketDirectory = await realpath(await mkdtemp(join(tmpdir(), 'vn-')))),
                'rpc.sock'
              )
        controller.signal.throwIfAborted()
        await new Promise<void>((resolve, reject) => {
          listener.once('error', reject)
          listener.listen(socket, () => {
            listener.off('error', reject)
            resolve()
          })
        })
        controller.signal.throwIfAborted()
        server.on('error', (error) => controller.abort(error))
        pipeServer?.on('error', (error) => controller.abort(error))
      }
      let processRequest: NodeProcessRequest
      if (external) {
        // 只有授权入口能通过 stdin 收到能力桥，解释器信息不包含路径或环境变量。
        processRequest = {
          language,
          source: request.source,
          mode: request.mode,
          cwd: this.options.cwd,
          sessionId: request.host?.sessionId,
          executionId: request.host?.executionId,
          environment: bridgeEnabled ? { VELAROS_HOST_SOCKET: socket } : {},
          bootstrap:
            language === 'python'
              ? JSON.stringify([
                  request.source,
                  request.input ?? null,
                  request.blobs,
                  bridgeEnabled ? { socket, token, bindings } : null,
                  ['node', 'python', ...(this.interpreters ?? [])],
                ])
              : JSON.stringify({ input: request.input ?? null, blobs: request.blobs }),
        }
      } else {
        const catalog = join(directory, 'host')
        packageCatalog = join(catalog, 'index.json')
        await mkdir(catalog, { mode: 0o700 })
        controller.signal.throwIfAborted()
        await writeFile(join(catalog, 'bridge.mjs'), nodeCapabilityBridge(), {
          mode: 0o600,
          signal: controller.signal,
        })
        const index: Array<{
          module: string
          member?: string
          namespace?: string
          summary: string
          client: string
          documentation: string
          documentationPath: string
          operationPaths: Readonly<Record<string, string>>
          operations: readonly string[]
          operationDirectory?: string
        }> = []
        const clients: Record<string, string> = Object.create(null)
        for (const [namespace, operations] of Object.entries(request.operations)) {
          controller.signal.throwIfAborted()
          const name = `host-${encodeURIComponent(namespace)}`
          const client = `${name}.mjs`
          const documentation = `${name}.d.ts`
          const operationDirectory = `${name}-operations`
          const aliases = (request.packages ?? []).flatMap((pkg) =>
            Object.entries(pkg.exports)
              .filter(([, target]) => target === namespace)
              .map(([member]) => ({ module: pkg.specifier, member, namespace }))
          )
          const metadata = request.host?.modules[namespace]
          const visibleOperations = metadata?.operations ?? operations
          const { declarations, operationDocs } = this.documentation(
            metadata?.declarations ?? '',
            namespace,
            visibleOperations,
            aliases[0]
          )
          controller.signal.throwIfAborted()
          if (!isEmpty(Object.keys(operationDocs))) {
            await mkdir(join(catalog, operationDirectory), { mode: 0o700 })
            for (const [operation, text] of Object.entries(operationDocs)) {
              controller.signal.throwIfAborted()
              await writeFile(
                join(catalog, operationDirectory, `${encodeURIComponent(operation)}.d.ts`),
                text,
                { mode: 0o600, signal: controller.signal }
              )
            }
          }
          controller.signal.throwIfAborted()
          clients[namespace] = client
          await writeFile(join(catalog, client), nodeCapabilityClient(namespace, operations), {
            mode: 0o600,
            signal: controller.signal,
          })
          controller.signal.throwIfAborted()
          await writeFile(join(catalog, documentation), declarations, {
            mode: 0o600,
            signal: controller.signal,
          })
          const entry = {
            module: namespace,
            summary: metadata?.summary ?? namespace,
            client,
            documentation,
            documentationPath: join(catalog, documentation),
            operationPaths: Object.fromEntries(
              Object.keys(operationDocs).map((operation) => [
                operation,
                join(catalog, operationDirectory, `${encodeURIComponent(operation)}.d.ts`),
              ])
            ),
            operations: visibleOperations,
            operationDirectory: optionalWhen(
              !isEmpty(Object.keys(operationDocs)),
              operationDirectory
            ),
          }
          // 组合成员按公开入口发现，实际导入仍共用同一模块绑定。
          if (!isEmpty(visibleOperations)) {
            if (isEmpty(aliases)) index.push(entry)
            else for (const alias of aliases) index.push({ ...entry, ...alias })
          }
        }
        controller.signal.throwIfAborted()
        // 会话工作区 ./scripts 里的脚本归模型自己管理；内置脚本按清单同步，不覆盖模型改动。
        const standardScripts = await this.workspaceScripts(controller.signal)
        await writeFile(
          join(catalog, 'index.json'),
          stringifyPretty({
            environment: runtimeLease?.environment.id ?? this.options.runtime?.id ?? 'base',
            importer: resolve(this.options.cwd, request.path ?? '__velaros_program__.mjs'),
            packages: nodeRuntimePackages.references([
              ...new Map(
                [
                  ...nodeRuntimePackages.defaults(this.options.packageDirectory),
                  ...(runtimeLease?.environment.packages ?? this.options.runtime?.packages ?? []),
                ].map((pkg) => [pkg.name, pkg])
              ).values(),
            ]),
            skills: (runtimeLease?.environment.skills ?? this.options.runtime?.skills ?? []).map(
              (skill) => ({
                ...skill,
                capabilities: skill.capabilities.filter((module) =>
                  Object.hasOwn(request.operations, module)
                ),
              })
            ),
            mode: request.mode ?? 'execute',
            projectRoots: request.host?.projectRoots ?? [],
            scriptWorkspace: this.options.scriptWorkspace ?? this.cwd,
            standard: standardScripts,
            capabilities: index,
          }),
          { mode: 0o600, signal: controller.signal }
        )
        controller.signal.throwIfAborted()
        outputFile = join(directory, 'output.ndjson')
        await writeFile(outputFile, '', { mode: 0o600, signal: controller.signal })
        controller.signal.throwIfAborted()
        const program = await nodeProgramSource(
          request,
          catalog,
          this.options.cwd,
          clients,
          this.options.packageDirectory,
          runtimeLease?.environment ?? this.options.runtime,
          this.options.scriptWorkspace ? standardScripts : undefined
        )
        controller.signal.throwIfAborted()
        processRequest = {
          binDirectories: runtimeLease?.binDirectories,
          source: request.source,
          language: request.language,
          mode: request.mode,
          bootstrap: program.bootstrap,
          preload: program.preload,
          entrypoint: program.entrypoint,
          cwd: this.options.cwd,
          scriptWorkspace:
            this.options.scriptWorkspace && join(this.options.scriptWorkspace, 'scripts'),
          sessionId: request.host?.sessionId,
          executionId: request.host?.executionId,
          environment: {
            VELAROS_HOST_DIR: catalog,
            VELAROS_OUTPUT_FILE: outputFile,
            VELAROS_HOST_SOCKET: socket,
            VELAROS_HOST_TOKEN: token,
          },
        }
      }
      // 用户审批不消耗准备额度，后续执行仍从完整计时额度开始并保留宿主等待停表。
      if (request.pipe)
        processRequest = {
          ...processRequest,
          pipe: request.pipe.map(({ language, code }) => ({ language, code })),
        }
      preparation.cancel()
      await this.options.authorize?.(processRequest, controller.signal)
      controller.signal.throwIfAborted()
      arm()
      processStarted = true
      const result = await this.options.execute(
        processRequest,
        (text, stream) => {
          if (stopping || isUndefined(log)) return
          try {
            const buffer = Buffer.from(text)
            const stored = buffer.subarray(0, Math.max(0, logLimit - logBytes))
            if (stored.length) writeSync(log, stored)
            logBytes += stored.length
            if (stored.length < buffer.length) {
              logTruncated = true
              controller.abort(
                new AppError('LIMIT', 'Execution stopped at the output archive limit.')
              )
            }
            onLog(text, stream)
          } catch (error) {
            Log.tag('NodeCodeRunner').caught('无法归档或投递进程输出，执行已取消', error)
            controller.abort(error)
          }
        },
        AbortSignal.any([controller.signal, transfer.signal])
      )
      stopping = true
      processSettled = !result.cleanupIncomplete
      if (terminal && pending.size && !controller.signal.aborted) {
        // 时钟曾因宿主调用暂停，收尾另设上限。超时或取消沿用未决调用回执。
        const wait = new Promise<void>((resolve) => {
          drained = resolve
        })
        const deadline = timers.after(CodeSurfaceTuning.handoffDrainMs, drained!)
        controller.signal.addEventListener('abort', drained!, { once: true })
        try {
          await wait
        } finally {
          deadline.cancel()
          controller.signal.removeEventListener('abort', drained!)
          drained = undefined
        }
        if (pending.size) pendingAtStop ??= [...pending]
      }
      try {
        await collectOutput()
      } catch (error) {
        Log.tag('NodeCodeRunner').caught('结构化输出归档校验失败', error)
        programError = shapeOperationFailure(error)
      }
      const handedOff = Boolean(
        terminal &&
          processSettled &&
          !controller.signal.aborted &&
          !signal?.aborted &&
          !result.timedOut &&
          !programError &&
          !logTruncated &&
          !dispatchFailed &&
          !pendingAtStop?.length &&
          !pending.size &&
          result.aborted &&
          (result.signal === 'SIGKILL' ||
            (process.platform === 'win32' && result.exitCode !== null))
      )
      const code =
        timedOut || result.timedOut
          ? 'TIMEOUT'
          : logTruncated || /heap out of memory|Allocation failed/u.test(result.stderr)
            ? 'TOO_LARGE'
            : terminal && !signal?.aborted
              ? 'RUNNER_CRASHED'
              : signal?.aborted || result.aborted
                ? 'ABORTED'
                : result.cleanupIncomplete
                  ? 'RUNNER_CRASHED'
                  : 'PROGRAM_ERROR'
      const ok =
        handedOff ||
        (!terminal &&
          result.exitCode === 0 &&
          !controller.signal.aborted &&
          !result.aborted &&
          !result.timedOut &&
          !result.cleanupIncomplete &&
          !programError)
      const diagnostic =
        !ok && code === 'PROGRAM_ERROR'
          ? (language === 'python' && !request.pipe ? pythonFailureHint(result.stderr) : '') ||
            readChildProcessDiagnostic(result.stderr, result.stdout)
          : ''
      const snapshot = output.snapshot()
      const captured = { ...snapshot, issues: [...snapshot.issues, ...outputIssues] }
      if (!isEmpty(captured.blocks))
        value = {
          default:
            captured.blocks.length === 1
              ? captured.blocks[0]!.value
              : captured.blocks.map((block) => block.value),
        }
      if (handedOff && terminal) onDecision?.(terminal)
      return {
        ok,
        value,
        output:
          !isEmpty(captured.blocks) ||
          !isEmpty(captured.issues) ||
          !isEmpty(Object.keys(captured.config))
            ? captured
            : undefined,
        logs: [],
        pendingCalls: pendingAtStop ?? [...pending],
        process: {
          ...result,
          handoff: handedOff ? true : undefined,
          ...(handedOff ? { aborted: false } : {}),
          stdout: result.stdout.slice(-NodeExecutionLimits.previewChars),
          stderr: result.stderr.slice(-NodeExecutionLimits.previewChars),
          logPath,
          logBytes,
          logTruncated,
          launched: true,
        },
        error: optionalWhen(
          !ok,
          (signal?.aborted ? shapeExecutionStop(signal.reason) : undefined) ??
            programError ??
            (/heap out of memory|Allocation failed/u.test(result.stderr)
              ? describeChildExit(result.exitCode, result.stderr)
              : {
                  code,
                  message: `${diagnostic ? `${diagnostic}\n` : ''}${request.pipe ? 'pipe' : language === 'node' ? 'Node' : language === 'python' ? 'Python' : language} execution failed: ${code}${timedOut ? ` (timeout ${request.timeoutMs} ms including child process waits)` : ''}, exitCode=${result.exitCode}, signal=${result.signal ?? 'none'}. Full output: ${logPath}`,
                })
        ),
      }
    } catch (error) {
      const stopped = signal?.aborted ? shapeExecutionStop(signal.reason) : undefined
      return {
        ...failure(
          stopped?.code ?? (timedOut ? 'TIMEOUT' : shapeOperationFailure(error).code),
          stopped?.message ?? String(error)
        ),
        pendingCalls: pendingAtStop ?? [...pending],
      }
    } finally {
      stopping = true
      timers.dispose()
      signal?.removeEventListener('abort', cancel)
      controller.abort(new AppError('CANCELLED', 'Execution ended.'))
      for (const connection of pipeConnections) connection.destroy()
      server.closeAllConnections()
      if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve()))
      if (!isUndefined(log)) closeSync(log)
      if (socketDirectory) await rm(socketDirectory, { recursive: true, force: true })
      // 能力目录和协议缓冲只服务本次进程；历史回看保留 output.log，正文已由运行时归档。
      // 未能证明进程树退出时保留现场，避免后台子进程仍在使用导入目录。
      if (directory && (!processStarted || processSettled)) {
        try {
          await rm(join(directory, 'host'), { recursive: true, force: true })
          if (outputFile) await rm(outputFile, { force: true })
          if (!processStarted) await rm(directory, { recursive: true, force: true })
        } catch (error) {
          Log.tag('NodeCodeRunner').caught('执行临时目录清理失败', error)
        }
      }
      if (runtimeLease) {
        try {
          if (!processStarted || processSettled) await runtimeLease.release()
          else await runtimeLease.retain?.()
        } catch (error) {
          Log.tag('NodeCodeRunner').caught('依赖环境租约保留，等待后续回收', error)
        }
      }
    }
  }
}

/** 宿主显式选择并注入经批准的标准 Node 进程环境。 */
export function createNodeCodeRunner(options: NodeCodeRunnerOptions): NodeCodeRunnerApi {
  return new NodeCodeRunner(options)
}
