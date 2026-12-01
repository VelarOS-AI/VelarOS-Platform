import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { describe, expect, test } from 'bun:test'

import { createPlatform } from '@velaros-ai/core/platform'

import type {
  ShellTerminalExit,
  ShellTerminalFactory,
  ShellTerminalProcess,
  ShellTerminalSpawnOptions,
} from '../../contract/requires.js'
import type { LocalShellHostApi } from '../../impl/local/LocalShellHost.js'
import { createLocalShellHost } from '../../impl/local/LocalShellHost.js'
import { ShellCommandRunner } from '../../impl/local/ShellCommandRunner.js'
import { ShellOutputDecoder } from '../../impl/local/ShellOutputDecoder.js'
import { shellProcessManager } from '../../impl/local/ShellProcessManager.js'
import type { ShellResolverApi } from '../../impl/local/ShellResolver.js'
import type {
  ShellBackgroundTaskRecord,
  ShellConsoleOutputEvent,
} from '../../types/shell-command.js'
import { plainTerminalText, readBoundedOutputSince } from '../../utils/output.js'
import { terminateProcessTree } from '../../utils/process.js'
import { ShellTuning } from '../../utils/tuning.js'

/**
 * 假的伪终端：进程是真起的（自成进程组，收尾时整组杀得掉），输出由测试手动吐，写进去的、改过的尺寸都记下来。
 * 真 node-pty 是原生模块，本包不依赖它；它的真机行为在宿主里验。
 */
class FakeTerminal implements ShellTerminalProcess {
  public readonly writes: string[] = []
  public readonly sizes: Array<[number, number]> = []
  public readonly kills: Array<string | undefined> = []
  private readonly child: ChildProcess
  private readonly dataListeners = new Set<(data: string) => void>()
  private ready = false

  constructor(
    public readonly file: string,
    public readonly args: string[],
    public readonly options: ShellTerminalSpawnOptions
  ) {
    this.child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' })
    // 和 Windows PTY 一样，句柄先返回，握手完成后才发布真实 PID。
    setTimeout(() => {
      this.ready = true
    }, 25)
  }

  public get pid(): number {
    return this.ready ? this.child.pid! : 0
  }

  public onData(listener: (data: string) => void): { dispose(): void } {
    this.dataListeners.add(listener)
    return { dispose: () => this.dataListeners.delete(listener) }
  }

  public onExit(listener: (event: ShellTerminalExit) => void): { dispose(): void } {
    const forward = (code: Nullable<number>, signal: Nullable<NodeJS.Signals>): void =>
      listener({ exitCode: code ?? 0, signal: signal ? 15 : 0 })
    this.child.once('exit', forward)
    return { dispose: () => this.child.off('exit', forward) }
  }

  public write(data: string): void {
    this.writes.push(data)
  }

  public resize(cols: number, rows: number): void {
    this.sizes.push([cols, rows])
  }

  public kill(signal?: string): void {
    this.kills.push(signal)
    this.child.kill((signal ?? 'SIGHUP') as NodeJS.Signals)
  }

  /** 替终端吐一段输出。 */
  public emit(data: string): void {
    for (const listener of this.dataListeners) listener(data)
  }
}

/** 等一小会儿，给子进程写输出、响应信号的时间。 */
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** 只把进程不存在视为退出；权限或其他系统错误不能冒充回收成功。 */
function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

/** 一直读控制台的增量输出，直到看到想要的那段或超时；返回到目前为止读到的全部文本。 */
async function readUntil(
  kernel: LocalShellHostApi,
  taskId: string,
  needle: string,
  timeoutMs = 10_000
): Promise<{ text: string; cursor: number }> {
  const deadline = Date.now() + timeoutMs
  let text = ''
  let cursor = 0
  while (Date.now() < deadline) {
    const chunk = await kernel.readConsoleOutput({ taskId, cursor })
    text += chunk.text
    cursor = chunk.cursor
    if (text.includes(needle)) return { text, cursor }
    await tick(25)
  }
  throw new Error(`控制台在 ${timeoutMs}ms 内没有出现「${needle}」，读到的是：${text}`)
}

/** 等到完整收尾；unknown 仍可能是根进程已退、继承管道尚未关闭。 */
async function waitUntilExited(
  kernel: LocalShellHostApi,
  taskId: string,
  timeoutMs = 10_000
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let status = 'running'
  while (Date.now() < deadline) {
    const [task] = await kernel.listBackgroundTasks({ taskId })
    status = task?.status ?? 'unknown'
    if (status === 'exited') return status
    await tick(25)
  }
  return status
}

describe('交互式命令的控制台', () => {
  test('dispose reentered by the terminal factory checks the late owner and permits cleanup retry', async () => {
    let exited: ((event: ShellTerminalExit) => void) | undefined
    let managed: ReturnType<typeof shellProcessManager.manageTerminal> | undefined
    let closing: Promise<void> | undefined
    let kills = 0
    const terminal: ShellTerminalProcess = {
      pid: 2_147_483_000,
      onData: () => ({ dispose: () => {} }),
      onExit: (listener) => {
        exited = listener
        return { dispose: () => {} }
      },
      write: () => {},
      resize: () => {},
      kill: () => {
        kills++
      },
    }
    const shells: ShellResolverApi = {
      resolve: () => ({
        shellPath: 'fixture-shell',
        kind: 'cmd',
        name: 'fixture',
        args: [],
        env: {},
        readiness: 'ready',
        version: 'fixture',
        recommendation: null,
      }),
      resolveReady: async () => shells.resolve(),
      resolveCommand: async (name) => ({ name, available: false, path: null, kind: null }),
      inspectPath: async () => [],
      refreshWindowsEnvironment: async () => ({ env: {}, revision: '', refreshed: true }),
    }
    const runner = new ShellCommandRunner({
      platform: 'win32',
      platformTools: createPlatform({ platform: 'win32', env: {} }),
      confinement: { mode: 'danger-full-access', workspaceRoot: process.cwd() },
      shells,
      processes: {
        manage: shellProcessManager.manage.bind(shellProcessManager),
        manageTerminal: (process, options) => {
          managed = shellProcessManager.manageTerminal(process, {
            ...options,
            terminationDeadlineMs: 10,
            terminateGraceMs: 1,
          })
          return managed
        },
        find: shellProcessManager.find.bind(shellProcessManager),
        captureIdentity: shellProcessManager.captureIdentity.bind(shellProcessManager),
        resolveStatus: shellProcessManager.resolveStatus.bind(shellProcessManager),
      },
      terminal: {
        spawn: () => {
          closing = runner.dispose()
          void closing.catch(() => {})
          return terminal
        },
      },
    })
    try {
      await expect(
        runner.run('fixture terminal', process.cwd(), {
          nativeCommand: { file: process.execPath, args: [] },
          background: true,
          interactive: true,
        })
      ).rejects.toMatchObject({ name: 'AbortError' })
      expect(closing).toBeDefined()
      await expect(closing!).rejects.toMatchObject({ code: 'PLATFORM' })
      expect(kills).toBeGreaterThan(0)
      expect(managed?.result?.cleanupIncomplete).toBe(true)
      const incomplete = managed!.result
      exited!({ exitCode: 0 })
      await runner.dispose()
      expect(incomplete?.cleanupIncomplete).toBe(true)
      expect(managed?.result?.cleanupIncomplete).toBe(false)
      await expect(runner.run('closed', process.cwd(), {})).rejects.toMatchObject({
        code: 'CLOSED',
      })
    } finally {
      exited?.({ exitCode: 0 })
      await runner.dispose()
    }
  })

  test.skipIf(process.platform !== 'win32')(
    'INV-19 Windows 管道中断终止真实父子进程并等待继承的输出管道关闭',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'velaros-console-tree-中文 '))
      const script = join(directory, 'parent.cjs')
      const kernel = createLocalShellHost({ cwd: directory })
      let pids: number[] = []
      const states: ShellBackgroundTaskRecord[] = []
      try {
        await writeFile(
          script,
          `
const { spawn } = require('node:child_process')
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true,
})
child.once('spawn', () => process.stdout.write(JSON.stringify({ parent: process.pid, child: child.pid }) + '\\nREADY\\n'))
setInterval(() => {}, 1000)
`
        )
        const started = await kernel.runCommand('managed parent and child', {
          nativeCommand: { file: process.execPath, args: [script] },
          background: true,
          interactive: true,
          sessionId: 'console-owner',
          onBackgroundTaskState: (task) => {
            states.push(task)
          },
        })
        const taskId = started.backgroundProcess!.taskId!
        expect(started.backgroundProcess!.console!.channel).toBe('pipe')
        const output = await readUntil(kernel, taskId, 'READY')
        const ids = /\{"parent":(\d+),"child":(\d+)\}/u.exec(output.text)
        expect(ids).not.toBeNull()
        pids = [Number(ids![1]), Number(ids![2])]
        expect(pids.every(processExists)).toBe(true)
        await expect(
          kernel.interruptConsole({ taskId, sessionId: 'other-session' })
        ).rejects.toMatchObject({ code: 'PERMISSION' })
        expect(pids.every(processExists)).toBe(true)

        const interrupted = await kernel.interruptConsole({ taskId, sessionId: 'console-owner' })
        expect(interrupted).toMatchObject({ accepted: true, status: 'exited' })
        expect(interrupted.message).toContain('终止受管进程树')
        const [task] = await kernel.listBackgroundTasks({ taskId })
        expect(task).toMatchObject({
          status: 'exited',
          cleanupIncomplete: false,
          console: { acceptsInput: false },
        })
        expect(task!.finishedAt).toBeNumber()
        expect(states.map((state) => state.status)).toEqual(['running', 'exited'])
        expect(await kernel.readConsoleOutput({ taskId })).toMatchObject({
          status: 'exited',
          acceptsInput: false,
        })
        const deadline = Date.now() + 5_000
        while (pids.some(processExists) && Date.now() < deadline) await tick(25)
        expect(pids.filter(processExists)).toEqual([])
      } finally {
        await kernel.dispose()
        for (const pid of pids)
          if (processExists(pid)) await terminateProcessTree(pid, 'SIGKILL', { platform: 'win32' })
        await rm(directory, { recursive: true, force: true })
      }
    },
    20_000
  )

  test('cursor 之后的增量输出如实给出，缓冲区挤掉的部分报成 droppedChars', () => {
    // 一共产生了 10 个字符，缓冲区只留下末尾 4 个。
    const since = readBoundedOutputSince('6789', 10, 8)
    expect(since).toEqual({ text: '89', cursor: 10, droppedChars: 0 })

    const dropped = readBoundedOutputSince('6789', 10, 2)
    expect(dropped).toEqual({ text: '6789', cursor: 10, droppedChars: 4 })

    const caughtUp = readBoundedOutputSince('6789', 10, 10)
    expect(caughtUp).toEqual({ text: '', cursor: 10, droppedChars: 0 })
  })

  test.skipIf(process.platform === 'win32')(
    '读 stdin 的命令跑在控制台里：看得到提示、写得进输入、中断得掉',
    async () => {
      const workingDirectory = await mkdtemp(join(tmpdir(), 'velaros-console-'))
      const kernel = createLocalShellHost({ cwd: workingDirectory })
      try {
        const started = await kernel.runCommand(
          `printf 'name? '; read -r answer; printf 'hi %s\\n' "$answer"; sleep 30`,
          { background: true, interactive: true, sessionId: 'session-console' }
        )

        const taskId = started.backgroundProcess?.taskId
        expect(taskId).toBeTruthy()
        expect(taskId).toMatch(/^[a-f0-9]{8}$/)
        expect(started.backgroundProcess?.console).toMatchObject({
          taskId,
          channel: 'pipe',
          acceptsInput: true,
        })

        // 命令先问一句，然后停在 read 上等输入。
        const prompt = await readUntil(kernel, taskId!, 'name? ')

        const written = await kernel.writeConsoleInput({ taskId: taskId!, text: 'velaros' })
        expect(written).toMatchObject({ taskId, accepted: true, status: 'running' })

        const answered = await readUntil(kernel, taskId!, 'hi velaros')
        expect(answered.text.slice(prompt.text.length)).toContain('hi velaros')

        // 相当于用户按 Ctrl+C：整个进程组收到 SIGINT。
        const interrupted = await kernel.interruptConsole({ taskId: taskId! })
        expect(interrupted.accepted).toBe(true)
        expect(await waitUntilExited(kernel, taskId!)).toBe('exited')

        // 进程没了，控制台还在任务上，只是不再接受输入。
        const afterExit = await kernel.readConsoleOutput({ taskId: taskId! })
        expect(afterExit.acceptsInput).toBe(false)
        expect(afterExit.text).toContain('hi velaros')

        const refused = await kernel.writeConsoleInput({ taskId: taskId!, text: 'late' })
        expect(refused.accepted).toBe(false)
      } finally {
        await kernel.dispose()
        await rm(workingDirectory, { recursive: true, force: true })
      }
    },
    30_000
  )

  test.skipIf(process.platform === 'win32')(
    '给了伪终端工厂：交互式任务在终端里跑，输出推给订阅方，回车、Ctrl+C、尺寸都经终端',
    async () => {
      const workingDirectory = await mkdtemp(join(tmpdir(), 'velaros-terminal-'))
      const spawned: FakeTerminal[] = []
      const terminal: ShellTerminalFactory = {
        spawn: (file, args, options) => {
          const fake = new FakeTerminal(file, args, options)
          spawned.push(fake)
          return fake
        },
      }
      const kernel = createLocalShellHost({ cwd: workingDirectory, terminal })
      try {
        const started = await kernel.runCommand('python3', {
          background: true,
          interactive: true,
          sessionId: 'session-terminal',
        })
        const taskId = started.backgroundProcess!.taskId!
        expect(started.backgroundProcess?.console).toMatchObject({
          channel: 'pty',
          acceptsInput: true,
        })
        const [fake] = spawned
        expect(fake!.pid).toBeGreaterThan(0)
        expect(started.backgroundProcess?.pid).toBe(fake!.pid)
        expect(shellProcessManager.find(fake!.pid)?.pid).toBe(fake!.pid)
        expect(fake?.options).toMatchObject({
          cwd: resolve(workingDirectory),
          cols: ShellTuning.command.consoleColumns,
          rows: ShellTuning.command.consoleRows,
          name: 'xterm-256color',
        })
        expect(fake?.options.env.TERM).toBe('xterm-256color')
        expect(fake?.args.join(' ')).toContain('python3')

        // 订阅之后吐的输出推过来，cursor 和读增量输出是同一把尺子。
        const events: ShellConsoleOutputEvent[] = []
        const stop = kernel.watchConsoleOutput({ taskId, sessionId: 'session-terminal' }, (event) =>
          events.push(event)
        )
        fake!.emit('\u001b[32m>>> \u001b[0m')
        expect(events).toEqual([{ taskId, text: '\u001b[32m>>> \u001b[0m', cursor: 13 }])
        stop()
        fake!.emit('1+1\r\n2\r\n')
        expect(events).toHaveLength(1)
        const read = await kernel.readConsoleOutput({ taskId, cursor: 13 })
        expect(read).toMatchObject({ text: '1+1\r\n2\r\n', cursor: 21, acceptsInput: true })

        // 回车在终端里是 \r，按键原样写；Ctrl+C 也是写进终端的一个字符。
        await kernel.writeConsoleInput({ taskId, text: 'print(1)' })
        await kernel.writeConsoleInput({ taskId, text: '\u001b[A', submit: false })
        expect((await kernel.interruptConsole({ taskId })).accepted).toBe(true)
        expect(fake!.writes).toEqual(['print(1)\r', '\u001b[A', '\u0003'])

        expect((await kernel.resizeConsole({ taskId, cols: 100, rows: 40 })).accepted).toBe(true)
        expect(fake!.sizes).toEqual([[100, 40]])
        await expect(kernel.resizeConsole({ taskId, cols: 0, rows: 40 })).rejects.toThrow('正整数')

        // 给模型看的输出去掉了颜色与回车。
        const [record] = await kernel.listBackgroundTasks({ taskId })
        expect(plainTerminalText(record!.recentOutput ?? '')).toBe('>>> 1+1\n2\n')

        // 错误会话不能通过补登记的 PID 越过原授权检查，也不能触碰终端。
        await expect(
          kernel.terminateBackgroundTask({ taskId, sessionId: 'another-session' })
        ).rejects.toMatchObject({ code: 'PERMISSION' })
        expect(fake!.kills).toEqual([])
        // 停掉任务：调用真实终端 kill，任务记下怎么结束的，控制台不再收输入。
        await kernel.terminateBackgroundTask({ taskId, sessionId: 'session-terminal' })
        expect(fake!.kills).toEqual(['SIGTERM'])
        expect(await waitUntilExited(kernel, taskId)).toBe('exited')
        const [ended] = await kernel.listBackgroundTasks({ taskId })
        expect(ended).toMatchObject({ status: 'exited', signal: 'SIGTERM', exitCode: null })
        expect(ended?.finishedAt).toBeNumber()
        expect(ended?.console?.acceptsInput).toBe(false)
        const refused = await kernel.writeConsoleInput({ taskId, text: 'late' })
        expect(refused.accepted).toBe(false)
      } finally {
        await kernel.dispose()
        await rm(workingDirectory, { recursive: true, force: true })
      }
    },
    30_000
  )

  test.skipIf(process.platform === 'win32')(
    '没给伪终端工厂时是管道：没有终端尺寸可改',
    async () => {
      const workingDirectory = await mkdtemp(join(tmpdir(), 'velaros-console-'))
      const kernel = createLocalShellHost({ cwd: workingDirectory })
      try {
        const started = await kernel.runCommand('sleep 30', { background: true, interactive: true })
        const taskId = started.backgroundProcess!.taskId!
        expect(started.backgroundProcess?.console?.channel).toBe('pipe')
        const resized = await kernel.resizeConsole({ taskId, cols: 80, rows: 24 })
        expect(resized.accepted).toBe(false)
        expect(resized.message).toContain('不在终端里')
      } finally {
        await kernel.dispose()
        await rm(workingDirectory, { recursive: true, force: true })
      }
    },
    30_000
  )

  test('终端输出整成纯文本：去掉控制序列，回车覆盖的只留最后一版，退格往回退', () => {
    expect(plainTerminalText('\u001b[1;31merror\u001b[0m: boom\r\n')).toBe('error: boom\n')
    expect(plainTerminalText('10%\r55%\r100%\ndone')).toBe('100%\ndone')
    expect(plainTerminalText('\u001b]0;标题\u0007$ ls\u001b[K\r\n')).toBe('$ ls\n')
    expect(plainTerminalText('ab\b \bc\u0007')).toBe('ac')
    expect(plainTerminalText('\u001b(B\u001b=中文')).toBe('中文')
  })

  test('管道解码保留真实替换字符，并区分跨块字符和非法字节', () => {
    const decoder = new ShellOutputDecoder()
    expect(decoder.write(Buffer.from('输出 �'))).toBe('输出 �')
    expect(decoder.write(Buffer.from([0xf0, 0x9f]))).toBe('')
    expect(decoder.write(Buffer.from([0x99, 0x82]))).toBe('🙂')
    expect(decoder.decodeErrors).toBe(0)
    expect(decoder.write(Buffer.from([0xff, 0x61]))).toBe('�a')
    expect(decoder.decodeErrors).toBe(1)
    expect(decoder.write(Buffer.from([0xe4, 0xb8]))).toBe('')
    expect(decoder.end()).toBe('�')
    expect(decoder.decodeErrors).toBe(2)
  })

  test.skipIf(process.platform === 'win32')(
    '普通后台任务没有控制台，写输入被如实拒绝，跨会话读取被挡住',
    async () => {
      const workingDirectory = await mkdtemp(join(tmpdir(), 'velaros-console-'))
      const kernel = createLocalShellHost({ cwd: workingDirectory })
      try {
        const started = await kernel.runCommand('sleep 30', {
          background: true,
          sessionId: 'session-console',
        })
        const taskId = started.backgroundProcess?.taskId
        expect(started.backgroundProcess?.console).toBeUndefined()

        const written = await kernel.writeConsoleInput({ taskId: taskId!, text: 'anything' })
        expect(written.accepted).toBe(false)
        expect(written.message).toContain('不是交互式')

        await expect(
          kernel.readConsoleOutput({ taskId: taskId!, sessionId: 'another-session' })
        ).rejects.toThrow('不属于当前会话')
      } finally {
        await kernel.dispose()
        await rm(workingDirectory, { recursive: true, force: true })
      }
    },
    30_000
  )

  test.skipIf(process.platform === 'win32')(
    '控制台的输入管道挂着 error 监听，进程不读输入时大段写入在时限内返回',
    async () => {
      const workingDirectory = await mkdtemp(join(tmpdir(), 'velaros-console-'))
      const kernel = createLocalShellHost({ cwd: workingDirectory })
      try {
        const started = await kernel.runCommand('sleep 30', { background: true, interactive: true })
        const taskId = started.backgroundProcess!.taskId!
        // 结构断言：管道断开时的 EPIPE 有人接，不会变成宿主进程的未捕获异常（bun 下 EPIPE 不抛，下一条用例在 Node 里实跑）。
        const stdin = shellProcessManager.find(started.backgroundProcess!.pid!)?.child?.stdin
        expect(stdin?.listenerCount('error')).toBeGreaterThan(0)

        // 进程一直不读输入：写 1 MB 也在时限内返回，不会让调用方一直挂着。
        const began = Date.now()
        const pasted = await kernel.writeConsoleInput({ taskId, text: 'x'.repeat(1024 * 1024) })
        expect(Date.now() - began).toBeLessThan(ShellTuning.command.consoleWriteTimeoutMs + 1_500)
        expect(pasted.accepted).toBe(true)
      } finally {
        await kernel.dispose()
        await rm(workingDirectory, { recursive: true, force: true })
      }
    },
    30_000
  )

  test.skipIf(process.platform === 'win32' || !Bun.which('node'))(
    '在 Node 里实跑：进程关了输入后再写、写到一半进程被停，宿主进程都不崩',
    async () => {
      const workingDirectory = await mkdtemp(join(tmpdir(), 'velaros-console-node-'))
      try {
        // 宿主跑在 Node（Electron 主进程）里，EPIPE 没人接会直接抛成未捕获异常；bun 下复现不了，所以把本机实现入口（`./local`）打包后交给 node 跑。
        await writeFile(
          join(workingDirectory, 'entry.ts'),
          `export { createLocalShellHost } from ${JSON.stringify(resolve(import.meta.dir, '../../local.ts'))}\n`
        )
        const built = await Bun.build({
          entrypoints: [join(workingDirectory, 'entry.ts')],
          outdir: workingDirectory,
          target: 'node',
          format: 'esm',
          naming: '[name].mjs',
        })
        expect(built.success).toBe(true)
        await writeFile(
          join(workingDirectory, 'scenario.mjs'),
          [
            "import { createLocalShellHost } from './entry.mjs'",
            "process.on('uncaughtException', (error) => { console.log('UNCAUGHT', error.code); process.exit(3) })",
            'const kernel = createLocalShellHost({ cwd: process.cwd() })',
            "const closed = await kernel.runCommand('exec 0<&-; sleep 5', { background: true, interactive: true })",
            'await new Promise((done) => setTimeout(done, 400))',
            "const refused = await kernel.writeConsoleInput({ taskId: closed.backgroundProcess.taskId, text: 'y' })",
            "const idle = await kernel.runCommand('sleep 20', { background: true, interactive: true })",
            "await kernel.writeConsoleInput({ taskId: idle.backgroundProcess.taskId, text: 'x'.repeat(1024 * 1024) })",
            'await kernel.dispose()',
            'await new Promise((done) => setTimeout(done, 300))',
            "console.log('survived', refused.accepted)",
          ].join('\n')
        )
        const run = Bun.spawnSync(['node', join(workingDirectory, 'scenario.mjs')], {
          cwd: workingDirectory,
          timeout: 30_000,
        })
        expect({ code: run.exitCode, stdout: run.stdout.toString().trim() }).toEqual({
          code: 0,
          stdout: 'survived false',
        })
      } finally {
        await rm(workingDirectory, { recursive: true, force: true })
      }
    },
    60_000
  )
})
