import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { connect, createServer as createNetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, test } from 'bun:test'

import { AppError, createAbortError, createTimeoutError } from '@velaros-ai/core/error'
import { OperationLimits } from '@velaros-ai/kernel'

import { NodeRuntimePackagePrefix } from '../src/contract/constants'
import { createNodeCodeRunner } from '../src/impl/NodeCodeRunner'
import type { CodeRunRequest } from '../src/types/runner'
import { executeNativeNode } from '../src/utils/native-process'
import { nodeCapabilityBridge } from '../src/utils/node-client'

// executeNativeNode / nodeSubprocessCodeRunner 的进程组宿主仅支持 POSIX。
const it = test.skipIf(process.platform === 'win32')
// 老版 Bun 没有 HTTP connection 处理器；明确拒绝，不静默悬挂等待。
const unsupportedBridge =
  process.platform === 'win32' &&
  !!process.versions.bun &&
  createServer().listenerCount('connection') === 0

const request = (source: string, extra: Partial<CodeRunRequest> = {}): CodeRunRequest => ({
  source,
  modules: {},
  blobs: {},
  input: null,
  operations: {},
  timeoutMs: 1000,
  ...extra,
})
const noCalls = async () => ({})
const log = () => {}

async function installPackage(root: string, name: string, version: string) {
  const directory = join(root, 'node_modules', name)
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify({
      name: 'aliased-original',
      version,
      type: 'module',
      exports: {
        '.': { import: './index.mjs', require: './index.cjs' },
        './feature': { import: './feature.mjs', require: './feature.cjs' },
      },
    })
  )
  for (const stem of ['index', 'feature']) {
    await writeFile(
      join(directory, `${stem}.mjs`),
      `export const value=${JSON.stringify(version)};`
    )
    await writeFile(join(directory, `${stem}.cjs`), `exports.value=${JSON.stringify(version)};`)
  }
  await writeFile(join(directory, 'README.md'), `Installed ${version}`)
}
async function fixture(run: (cwd: string, directory: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'native-script-test-'))
  const cwd = join(root, 'workspace')
  await mkdir(cwd)
  try {
    await run(cwd, join(root, 'runs'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

describe('INV-28 宿主 Node 进程注入与回收', () => {
  test.skipIf(unsupportedBridge)('同一运行器按当次声明、操作和公开入口生成能力文档', () =>
    fixture(async (cwd, directory) => {
      const namespace = 'velaros:catalog-example'
      const published: Array<{ operations: string[]; document: string }> = []
      const runner = createNodeCodeRunner({
        cwd,
        directory,
        execute: async ({ environment }) => {
          const index = JSON.parse(
            await readFile(join(environment.VELAROS_HOST_DIR!, 'index.json'), 'utf8')
          )
          const paths = index.capabilities[0].operationPaths
          const operations = Object.keys(paths)
          published.push({ operations, document: await readFile(paths[operations[0]!], 'utf8') })
          return { exitCode: 0, signal: null, stdout: '', stderr: '' }
        },
      })
      const initial = `declare module '${namespace}' { export function read(): string; export function write(value: string): void }`
      const updated = initial.replace('value: string', 'value: number')
      for (const [specifier, operation, declarations] of [
        ['velaros:catalog-first', 'read', initial],
        ['velaros:catalog-first', 'read', initial],
        ['velaros:catalog-second', 'read', initial],
        ['velaros:catalog-second', 'write', initial],
        ['velaros:catalog-second', 'write', updated],
      ] as const) {
        const result = await runner.run(
          request('', {
            operations: { [namespace]: [operation] },
            packages: [{ specifier, exports: { tool: namespace } }],
            host: {
              sessionId: 'catalog',
              executionId: String(published.length),
              modules: { [namespace]: { summary: namespace, declarations } },
            },
          }),
          noCalls,
          log
        )
        expect(result.ok).toBe(true)
        expect(published.at(-1)?.operations).toEqual([operation])
        expect(published.at(-1)?.document).toContain(`from "${specifier}"`)
      }
      expect(published[0]).toEqual(published[1])
      expect(published[3]?.document).toContain('value: string')
      expect(published[4]?.document).toContain('value: number')
    })
  )

  test('reused Node capability sockets retain one close observer and release only live sockets', () =>
    fixture(async (cwd) => {
      await writeFile(join(cwd, 'bridge.mjs'), nodeCapabilityBridge())
      const entrypoint = join(cwd, 'reuse.mjs')
      await writeFile(
        entrypoint,
        `import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer, globalAgent} from 'node:http';
import {join} from 'node:path';
import {invoke, releaseCalls} from './bridge.mjs';
const warnings = [];
process.on('warning', warning => warnings.push(warning.name));
const socketPath = process.platform === 'win32' ? '\\\\\\\\.\\\\pipe\\\\velaros-reuse-'+process.pid : join(process.cwd(), 'bridge.sock');
process.env.VELAROS_HOST_SOCKET = socketPath;
process.env.VELAROS_HOST_TOKEN = 'test-token';
const clients = new Set(), counts = [], unrefs = new Map();
globalAgent.on('free', socket => {
  if (!clients.has(socket)) {
    clients.add(socket);
    const unref = socket.unref;
    socket.unref = function () { unrefs.set(socket, (unrefs.get(socket) ?? 0) + 1); return unref.call(this); };
  }
  counts.push(socket.listenerCount('close'));
});
let calls = 0;
const server = createServer((request, response) => {
  request.resume();
  request.on('end', () => response.end(JSON.stringify({value: ++calls})));
});
try {
  server.listen(socketPath);
  await once(server, 'listening');
  for (let index = 1; index <= 32; index++) assert.equal(await invoke('demo', 'read', {}), index);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(clients.size, 1, 'the requests must actually reuse one socket');
  assert.equal(Math.max(...counts), counts[0], 'close observers must not accumulate');
  assert.deepEqual(warnings, []);
  const first = [...clients][0];
  unrefs.set(first, 0);
  releaseCalls();
  assert.equal(unrefs.get(first), 1);
  const closed = once(first, 'close');
  first.destroy();
  await closed;
  unrefs.set(first, 0);
  releaseCalls();
  assert.equal(unrefs.get(first), 0, 'closed sockets must leave the release set');
  assert.equal(await invoke('demo', 'read', {}), 33);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(clients.size, 2);
  const second = [...clients][1];
  unrefs.set(second, 0);
  releaseCalls();
  assert.equal(unrefs.get(first), 0);
  assert.equal(unrefs.get(second), 1, 'a replacement socket must be tracked');
  assert.deepEqual(warnings, []);
  console.log(JSON.stringify({calls, sockets: clients.size, closeObservers: counts[0]}));
} finally {
  globalAgent.destroy();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
`
      )
      const result = execFileSync('node', [entrypoint], {
        cwd,
        encoding: 'utf8',
        timeout: 5000,
      })
      expect(JSON.parse(result)).toMatchObject({ calls: 33, sockets: 2 })
    }))

  test.skipIf(unsupportedBridge)('能力目录准备中取消会停止后续写入并释放租约，不启动进程', () =>
    fixture(async (cwd, directory) => {
      const controller = new AbortController()
      let released = 0
      let authorized = 0
      let launched = 0
      const runner = createNodeCodeRunner({
        cwd,
        directory,
        acquireRuntime: async () => ({
          environment: { id: 'preparation', packages: [], skills: [] },
          release: async () => {
            released++
          },
        }),
        authorize: async () => {
          authorized++
        },
        execute: async () => {
          launched++
          return { exitCode: 0, signal: null, stdout: '', stderr: '' }
        },
      })
      const result = await runner.run(
        request('', {
          operations: { demo: ['read'], later: ['read'] },
          host: {
            sessionId: 'preparation',
            executionId: 'cancel',
            modules: {
              demo: {
                summary: '取消发生在实际能力声明准备时',
                get declarations() {
                  controller.abort()
                  return "declare module 'velaros:demo' { export function read(): Promise<string> }"
                },
              },
            },
          },
        }),
        noCalls,
        log,
        controller.signal
      )
      expect(result).toMatchObject({ ok: false, error: { code: 'ABORTED' } })
      expect(result.process).toBeUndefined()
      expect({ released, authorized, launched }).toEqual({
        released: 1,
        authorized: 0,
        launched: 0,
      })
      expect(await readdir(directory)).toEqual([])
    })
  )

  test.skipIf(unsupportedBridge)('准备阶段超时通知租约获取并回收迟到租约', () =>
    fixture(async (cwd, directory) => {
      let released = 0
      let launched = 0
      const runner = createNodeCodeRunner({
        cwd,
        directory,
        acquireRuntime: async (signal) => {
          await new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true })
          )
          return {
            environment: { id: 'late-preparation', packages: [], skills: [] },
            release: async () => {
              released++
            },
          }
        },
        execute: async () => {
          launched++
          return { exitCode: 0, signal: null, stdout: '', stderr: '' }
        },
      })
      const result = await runner.run(request('', { timeoutMs: 30 }), noCalls, log)
      expect(result).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } })
      expect(result.error?.message).toContain('准备')
      expect(result.process).toBeUndefined()
      expect({ released, launched }).toEqual({ released: 1, launched: 0 })
    })
  )

  it('Execa 启动文件、Node 子进程和并发孙进程继承同一授权包，磁盘脚本保持原生解析', () =>
    fixture(async (root, directory) => {
      const cwd = join(root, '有 空格')
      await mkdir(cwd)
      await writeFile(
        join(cwd, 'saved.mjs'),
        "import {read} from 'velaros:demo'; console.log(JSON.stringify(await read({from:'file'})))"
      )
      await writeFile(
        join(cwd, '__velaros_program__.mjs'),
        "import {read} from 'velaros:demo'; console.log(JSON.stringify(await read({from:'disk'})))"
      )
      await writeFile(
        join(cwd, 'fork.mjs'),
        "import {read} from 'velaros:demo'; process.send(await read({from:'fork'}))"
      )
      const runner = createNodeCodeRunner({ cwd, directory, execute: executeNativeNode })
      const calls: unknown[] = []
      const dispatch = async (call: { input: unknown }) => {
        calls.push(call.input)
        return { value: call.input }
      }
      const shell = await runner.run(
        request(
          "import {execa} from 'execa';console.log((await execa(process.execPath,['saved.mjs'])).stdout)",
          {
            input: undefined,
            operations: { demo: ['read'] },
          }
        ),
        dispatch,
        log
      )
      expect(shell).toMatchObject({ ok: true })
      expect(shell.process?.stdout).toContain('file')
      const children = await runner.run(
        request(
          "import {execFile} from 'node:child_process'; import {promisify} from 'node:util'; await Promise.all(['saved.mjs','__velaros_program__.mjs'].map(async file=>console.log((await promisify(execFile)(process.execPath,[file])).stdout)))",
          { operations: { demo: ['read'] }, timeoutMs: 3000 }
        ),
        dispatch,
        log
      )
      expect(children.ok).toBe(true)
      expect(children.process?.stdout).toContain('disk')
      expect(calls.map((value) => JSON.stringify(value)).sort()).toEqual([
        '{"from":"disk"}',
        '{"from":"file"}',
        '{"from":"file"}',
      ])
      const forked = await runner.run(
        request(
          "import {fork} from 'node:child_process'; const child=fork('fork.mjs'); await new Promise((resolve,reject)=>{child.on('message', value=>console.log(JSON.stringify(value)));child.on('exit',code=>code ? reject(new Error(String(code))) : resolve());child.on('error',reject)})",
          { operations: { demo: ['read'] }, timeoutMs: 3000 }
        ),
        dispatch,
        log
      )
      expect(forked).toMatchObject({ ok: true })
      expect(forked.process?.stdout).toContain('fork')
      const denied = await runner.run(
        request(
          "import {execa} from 'execa';console.log((await execa(process.execPath,['saved.mjs'])).stdout)",
          { input: undefined }
        ),
        dispatch,
        log
      )
      expect(denied.ok).toBe(false)
      expect(denied.process?.stderr).toContain('PERMISSION')
      expect(calls.length).toBe(4)
    }))
  test('预取消和审批拒绝均不启动进程', () =>
    fixture(async (cwd, directory) => {
      let launches = 0
      const runner = createNodeCodeRunner({
        cwd,
        directory,
        authorize: async () => {
          throw new Error('denied')
        },
        execute: async () => {
          launches++
          throw new Error('unexpected')
        },
      })
      expect(
        (await runner.run(request('console.log(1)'), noCalls, log, AbortSignal.abort())).error?.code
      ).toBe('ABORTED')
      expect((await runner.run(request('console.log(1)'), noCalls, log)).error?.message).toContain(
        'denied'
      )
      expect(launches).toBe(0)
    }))
  for (const [cause, code, message] of [
    [null, 'OPERATION_FAILED', 'null'],
    [undefined, 'OPERATION_FAILED', 'undefined'],
    ['host failed', 'OPERATION_FAILED', 'host failed'],
    [new AppError('CONFLICT', 'host conflict'), 'CONFLICT', 'host conflict'],
  ] as const)
    test.skipIf(unsupportedBridge)(`进程口拒绝 ${message} 时仍返回失败回执`, () =>
      fixture(async (cwd, directory) => {
        const runner = createNodeCodeRunner({
          cwd,
          directory,
          execute: async () => {
            throw cause
          },
        })
        const result = await runner.run(request(''), noCalls, log)
        expect(result.ok).toBe(false)
        expect(result.error?.code).toBe(code)
        expect(result.error?.message).toContain(message)
      })
    )
  test('注入的进程收束失败不能报告成功', () =>
    fixture(async (cwd, directory) => {
      const runner = createNodeCodeRunner({
        cwd,
        directory,
        execute: async () => ({
          exitCode: 0,
          signal: null,
          stdout: 'partial',
          stderr: '',
          cleanupIncomplete: true,
        }),
      })
      const result = await runner.run(request(''), noCalls, log)
      expect(result.ok).toBe(false)
      expect(result.error?.code).toBe('RUNNER_CRASHED')
      expect(result.process?.stdout).toBe('partial')
      const [run] = await readdir(directory)
      expect(await readdir(join(directory, run!, 'host'))).toContain('index.json')
    }))
  test('已退出的执行清理能力目录和协议缓冲，保留完整日志供历史回看', () =>
    fixture(async (cwd, directory) => {
      const runner = createNodeCodeRunner({
        cwd,
        directory,
        execute: async (_request, output) => {
          output('persistent log', 'stdout')
          return { exitCode: 0, signal: null, stdout: 'persistent log', stderr: '' }
        },
      })
      const result = await runner.run(request(''), noCalls, log)
      expect(result.ok).toBe(true)
      expect(await readFile(result.process!.logPath!, 'utf8')).toBe('persistent log')
      const [run] = await readdir(directory)
      expect(await readdir(join(directory, run!))).toEqual(['output.log'])
    }))
  test('注入回调的观察日志按小额度截存并取消，普通执行保留原日志额度', () =>
    fixture(async (cwd, directory) => {
      const limit = OperationLimits.observationChars * 4
      const chunk = 'x'.repeat(limit + 1)
      for (const mode of ['observe', 'execute'] as const) {
        let cancelled = false
        const runner = createNodeCodeRunner({
          cwd,
          directory,
          execute: async (_request, output, signal) => {
            // 只验证真实日志回调的机械截存，不启动 Node，也不证明操作系统只读隔离。
            output(chunk, 'stdout')
            cancelled = signal.aborted
            return { exitCode: 0, signal: null, stdout: chunk, stderr: '', aborted: signal.aborted }
          },
        })
        const result = await runner.run(request('', { mode }), noCalls, log)
        const expected = mode === 'observe' ? limit : Buffer.byteLength(chunk)
        expect(cancelled).toBe(mode === 'observe')
        expect(result.ok).toBe(mode === 'execute')
        expect(result.process?.logTruncated).toBe(mode === 'observe')
        expect(result.process?.logBytes).toBe(expected)
        expect((await readFile(result.process!.logPath!)).length).toBe(expected)
        if (mode === 'observe') expect(result.error?.code).toBe('TOO_LARGE')
      }
    }))
  it('真实 Node 同步失败、输出与 Execa heredoc 使用同一进程口', () =>
    fixture(async (cwd, directory) => {
      const runner = createNodeCodeRunner({ cwd, directory, execute: executeNativeNode })
      const result = await runner.run(
        request(
          "import {execaCommand} from 'execa';console.log((await execaCommand(\"cat <<'EOF' > note.txt\\n$notExpanded `literal`\\nEOF\\ncat note.txt\",{shell:true})).stdout)",
          {
            input: undefined,
          }
        ),
        noCalls,
        log
      )
      expect(result.ok).toBe(true)
      expect(await readFile(join(cwd, 'note.txt'), 'utf8')).toBe('$notExpanded `literal`\n')
      const failed = await runner.run(
        request("console.log('before');throw new Error('failed')"),
        noCalls,
        log
      )
      expect(failed.error?.message).toBe('failed')
      expect(failed.process?.stdout).toContain('before')
    }))
  test('非零退出把 stdout 中的编译诊断放在通用失败信息前', () =>
    fixture(async (cwd, directory) => {
      const diagnostic = 'Game.csproj: error MSB3943: Content.zip is in use'
      const runner = createNodeCodeRunner({
        cwd,
        directory,
        execute: async () => ({ exitCode: 1, signal: null, stdout: diagnostic, stderr: '' }),
      })
      const result = await runner.run(request('process.exitCode = 1'), noCalls, log)
      expect(result.error?.code).toBe('PROGRAM_ERROR')
      expect(result.error?.message.split('\n')[0]).toBe(diagnostic)
      expect(result.process?.exitCode).toBe(1)
    }))
  it('超时后回收同一进程组中的子进程', () =>
    fixture(async (cwd, directory) => {
      const runner = createNodeCodeRunner({ cwd, directory, execute: executeNativeNode })
      const result = await runner.run(
        request(
          "import {spawn} from 'node:child_process';import {writeFileSync} from 'node:fs';const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});writeFileSync('pid.txt',String(child.pid));setInterval(()=>{},1000)",
          { timeoutMs: 500 }
        ),
        noCalls,
        log
      )
      expect(result.error?.code).toBe('TIMEOUT')
      const pid = Number(await readFile(join(cwd, 'pid.txt'), 'utf8'))
      expect(() => process.kill(pid, 0)).toThrow()
    }))
  it('输出在异常和 CPU 超时后仍保留，不会被 catch 隐藏非法输出', () =>
    fixture(async (cwd, directory) => {
      const runner = createNodeCodeRunner({ cwd, directory, execute: executeNativeNode })
      for (const tail of ["throw new Error('failed')", 'while(true){}']) {
        const result = await runner.run(
          request(`import {output} from 'velaros';output({n:42});${tail}`, { timeoutMs: 300 }),
          noCalls,
          log
        )
        expect(result.ok).toBe(false)
        expect(result.output?.blocks[0]?.value).toEqual({ n: 42 })
      }
    }))
})

describe('INV-46 显式宿主 npm 安装与工作区包身份', () => {
  it('工作区旧版 CJS 与宿主 Execa 独立导入，目录保留两种实际身份', () =>
    fixture(async (cwd, directory) => {
      const local = join(cwd, 'node_modules', 'execa')
      await mkdir(local, { recursive: true })
      await writeFile(
        join(local, 'package.json'),
        JSON.stringify({ name: 'execa', version: '5.0.0', main: 'index.cjs' })
      )
      await writeFile(join(local, 'index.cjs'), 'module.exports=()=>"workspace";')
      const runner = createNodeCodeRunner({ cwd, directory, execute: executeNativeNode })
      const result = await runner.run(
        request(
          `
        import local from 'execa';
        import {execa} from 'velaros:npm/execa';
        import {readFileSync} from 'node:fs';
        const pkg=JSON.parse(readFileSync(process.env.VELAROS_HOST_DIR+'/index.json','utf8')).packages.find(p=>p.name==='execa');
        export default {local:local(),host:(await execa(process.execPath,['-e','process.stdout.write("42")'],{stdin:'ignore'})).stdout,pkg};
      `,
          { timeoutMs: 3000 }
        ),
        noCalls,
        log
      )
      expect(result).toMatchObject({
        ok: true,
        value: {
          local: 'workspace',
          host: '42',
          pkg: { source: 'workspace', version: '5.0.0', runtimeImport: 'velaros:npm/execa' },
        },
      })
      const pkg = (
        result.value as {
          pkg: { runtimeVersion: string; runtimePackageJson: string; runtimeReadme: string }
        }
      ).pkg
      expect(pkg.runtimeVersion).not.toBe('5.0.0')
      expect(JSON.parse(await readFile(pkg.runtimePackageJson, 'utf8')).version).toBe(
        pkg.runtimeVersion
      )
      expect(await readFile(pkg.runtimeReadme, 'utf8')).toContain('execa')
      const bare = await runner.run(
        request("import {execa} from 'execa'; export default typeof execa;"),
        noCalls,
        log
      )
      expect(bare.ok).toBe(false)
      expect(bare.process?.stderr).toContain('execa')
    }))

  it('作用域别名、公开子路径、ESM/CJS 子进程使用同一宿主快照', () =>
    fixture(async (cwd, directory) => {
      const host = join(cwd, 'host')
      for (const name of ['tool-alias', '@tools/alias']) {
        await installPackage(cwd, name, 'workspace')
        await installPackage(host, name, 'host')
      }
      await writeFile(
        join(cwd, 'child.mjs'),
        "import {value} from 'velaros:npm/@tools/alias/feature';console.log(value);"
      )
      await writeFile(
        join(cwd, 'child.cjs'),
        "console.log(require('velaros:npm/tool-alias').value,require('velaros:npm/@tools/alias/feature').value);"
      )
      const runner = createNodeCodeRunner({
        cwd,
        directory,
        execute: executeNativeNode,
        runtime: {
          id: 'alias-host',
          packages: ['tool-alias', '@tools/alias'].map((name) => ({
            name,
            version: 'host',
            directory: host,
          })),
          skills: [],
        },
      })
      const result = await runner.run(
        request(
          `
        import {value as local} from '@tools/alias';
        import {value as host} from 'velaros:npm/tool-alias';
        import {value as feature} from 'velaros:npm/@tools/alias/feature';
        import {execFileSync} from 'node:child_process';
        export default {local,host,feature,esm:execFileSync(process.execPath,['child.mjs'],{encoding:'utf8'}).trim(),cjs:execFileSync(process.execPath,['child.cjs'],{encoding:'utf8'}).trim()};
      `,
          { timeoutMs: 3000 }
        ),
        noCalls,
        log
      )
      expect(result).toMatchObject({
        ok: true,
        value: { local: 'workspace', host: 'host', feature: 'host', esm: 'host', cjs: 'host host' },
      })
      const hidden = await runner.run(
        request("import 'velaros:npm/@tools/alias/private';"),
        noCalls,
        log
      )
      expect(hidden).toMatchObject({ ok: false, error: { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' } })
    }))

  it('未授权安装和路径越界拒绝，能力与组合包不能覆盖宿主命名空间', () =>
    fixture(async (cwd, directory) => {
      let launches = 0
      const runner = createNodeCodeRunner({
        cwd,
        directory,
        execute: async (...args) => {
          launches++
          return executeNativeNode(...args)
        },
      })
      for (const suffix of [
        'uninstalled',
        'execa/../yaml',
        'execa/%2e%2e/yaml',
        'execa//index.js',
        'execa/./index.js',
        'execa/index.js?x',
        'execa/index.js#x',
      ]) {
        const result = await runner.run(
          request(`import ${JSON.stringify(NodeRuntimePackagePrefix + suffix)};`),
          noCalls,
          log
        )
        expect(result).toMatchObject({ ok: false, error: { code: 'PERMISSION' } })
      }
      const dispatched = launches
      for (const specifier of ['velaros:npm/execa', 'velaros:npm/unknown', 'npm/execa']) {
        const result = await runner.run(
          request('', { operations: { [specifier]: ['run'] } }),
          noCalls,
          log
        )
        expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
      }
      const combination = await runner.run(
        request('', { packages: [{ specifier: 'velaros:npm/execa', exports: {} }] }),
        noCalls,
        log
      )
      expect(combination).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
      expect(launches).toBe(dispatched)
    }))

  it('后续执行获取新租约，显式导入与目录版本同步，旧租约正常释放', () =>
    fixture(async (cwd, directory) => {
      const roots = ['one', 'two'].map((version) => join(cwd, version))
      for (const [index, root] of roots.entries())
        await installPackage(root, 'tool-alias', String(index + 1))
      let acquired = 0
      let released = 0
      const runner = createNodeCodeRunner({
        cwd,
        directory,
        execute: executeNativeNode,
        acquireRuntime: async () => {
          const index = acquired++
          return {
            environment: {
              id: String(index),
              packages: [
                { name: 'tool-alias', version: String(index + 1), directory: roots[index]! },
              ],
              skills: [],
            },
            binDirectories: [],
            release: async () => {
              released++
            },
          }
        },
      })
      for (const value of ['1', '2']) {
        const result = await runner.run(
          request(
            "import {value} from 'velaros:npm/tool-alias';import {readFileSync} from 'node:fs';const pkg=JSON.parse(readFileSync(process.env.VELAROS_HOST_DIR+'/index.json','utf8')).packages.find(p=>p.name==='tool-alias');export default {value,version:pkg.runtimeVersion};"
          ),
          noCalls,
          log
        )
        expect(result).toMatchObject({ ok: true, value: { value, version: value } })
      }
      expect(acquired).toBe(2)
      expect(released).toBe(2)
    }))
})

// 传输测试注入受控宿主端口，不依赖默认运行器的 POSIX 进程组；Windows 也必须实跑。
function bridgeRequest(
  socketPath: string,
  token: string,
  body: string,
  path = '/',
  afterContinue?: () => void
) {
  return new Promise<string>((resolve, reject) => {
    const outgoing = httpRequest(
      {
        socketPath,
        path,
        method: 'POST',
        agent: false,
        headers: {
          authorization: `Bearer ${token}`,
          'content-length': Buffer.byteLength(body),
          connection: 'close',
          ...(afterContinue ? { expect: '100-continue' } : {}),
        },
      },
      (incoming) => {
        let response = `${incoming.statusCode} ${incoming.statusMessage}\n`
        incoming.setEncoding('utf8')
        incoming.on('error', reject)
        incoming.on('data', (chunk) => {
          response += chunk
        })
        // HTTP 正文完整即完成；TCP 半关闭时间不属于能力等待或程序执行预算。
        incoming.on('end', () => resolve(response))
      }
    )
    outgoing.on('error', reject)
    outgoing.setTimeout(2000, () => outgoing.destroy(new Error('bridge request timed out')))
    if (afterContinue) {
      outgoing.once('continue', () => {
        afterContinue()
        outgoing.end(body)
      })
      outgoing.flushHeaders()
    } else outgoing.end(body)
  })
}

test.skipIf(unsupportedBridge)(
  'authorized bridge replies with the upstream timeout when stopped after headers but before the body',
  () =>
    fixture(async (cwd, directory) => {
      const controller = new AbortController()
      const reason = createTimeoutError('deadline after accepted headers')
      let calls = 0
      const runner = createNodeCodeRunner({
        cwd,
        directory,
        execute: async (input) => {
          const response = await bridgeRequest(
            input.environment.VELAROS_HOST_SOCKET!,
            input.environment.VELAROS_HOST_TOKEN!,
            JSON.stringify({ namespace: 'demo', operation: 'read', input: null }),
            '/',
            () => controller.abort(reason)
          )
          expect(response).toContain('409')
          expect(response).toContain('TIMEOUT')
          expect(response).toContain(reason.message)
          return {
            exitCode: 1,
            signal: null,
            stdout: '',
            stderr: '',
            aborted: true,
            timedOut: false,
          }
        },
      })
      const result = await runner.run(
        request('', { operations: { demo: ['read'] } }),
        async () => {
          calls++
          return { value: null }
        },
        log,
        controller.signal
      )
      expect(result).toMatchObject({
        ok: false,
        error: { code: 'TIMEOUT', message: reason.message },
      })
      expect(calls).toBe(0)
    })
)

for (const scenario of [
  {
    name: 'timeout',
    reason: () => createTimeoutError('upstream control deadline'),
    code: 'TIMEOUT',
  },
  {
    name: 'cancellation',
    reason: () => createAbortError('upstream task cancellation'),
    code: 'ABORTED',
  },
])
  test.skipIf(unsupportedBridge)(
    `authorized stopped bridge preserves upstream ${scenario.name} while invalid tokens stay denied`,
    () =>
      fixture(async (cwd, directory) => {
        const controller = new AbortController()
        const reason = scenario.reason()
        let launches = 0
        let calls = 0
        const runner = createNodeCodeRunner({
          cwd,
          directory,
          execute: async (input) => {
            launches++
            controller.abort(reason)
            const body = JSON.stringify({ namespace: 'demo', operation: 'read', input: null })
            const denied = await bridgeRequest(
              input.environment.VELAROS_HOST_SOCKET!,
              'wrong-token',
              body
            )
            expect(denied).toContain('403')
            expect(denied).toContain('PERMISSION')
            const stopped = await bridgeRequest(
              input.environment.VELAROS_HOST_SOCKET!,
              input.environment.VELAROS_HOST_TOKEN!,
              body
            )
            expect(stopped).toContain('409')
            expect(stopped).toContain(scenario.code)
            expect(stopped).toContain(reason.message)
            expect(stopped).not.toContain('PERMISSION')
            return {
              exitCode: 1,
              signal: null,
              stdout: '',
              stderr: '',
              aborted: true,
              timedOut: false,
            }
          },
        })
        const run = request('', { operations: { demo: ['read'] } })
        const dispatch = async () => {
          calls++
          return { value: 'unexpected' }
        }
        const early = await runner.run(run, dispatch, log, AbortSignal.abort(reason))
        expect(early).toMatchObject({
          ok: false,
          error: { code: scenario.code, message: reason.message },
        })
        expect(launches).toBe(0)
        const result = await runner.run(run, dispatch, log, controller.signal)
        expect(result).toMatchObject({
          ok: false,
          error: { code: scenario.code, message: reason.message },
        })
        expect(launches).toBe(1)
        expect(calls).toBe(0)
      })
  )

test.skipIf(unsupportedBridge)(
  'bridge test client completes a framed HTTP response before TCP closes',
  () =>
    fixture(async (_cwd, directory) => {
      await mkdir(directory, { recursive: true })
      const socketPath =
        process.platform === 'win32'
          ? `\\\\.\\pipe\\velaros-bridge-test-${process.pid}-${Date.now()}`
          : join(directory, 'response.sock')
      const sockets = new Set<Socket>()
      const server = createNetServer((socket) => {
        sockets.add(socket)
        socket.once('data', () =>
          socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\n{}')
        )
      })
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(socketPath, resolve)
        })
        expect(await bridgeRequest(socketPath, 'test', '{}')).toBe('200 OK\n{}')
      } finally {
        for (const socket of sockets) socket.destroy()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })
)

test.skipIf(unsupportedBridge)(
  'preparation deadline excludes approval and preserves host wait clock suspension',
  () =>
    fixture(async (cwd, directory) => {
      const runner = createNodeCodeRunner({
        cwd,
        directory,
        authorize: async (_request, signal) => {
          await Bun.sleep(1100)
          expect(signal.aborted).toBe(false)
        },
        execute: async (input, _output, signal) => {
          const reply = await bridgeRequest(
            input.environment.VELAROS_HOST_SOCKET!,
            input.environment.VELAROS_HOST_TOKEN!,
            JSON.stringify({ namespace: 'demo', operation: 'read', input: null })
          )
          expect(reply).toContain('200 OK')
          expect(signal.aborted).toBe(false)
          return { exitCode: 0, signal: null, stdout: '', stderr: '' }
        },
      })
      const outcome = await runner.run(
        request('', { operations: { demo: ['read'] }, timeoutMs: 1000 }),
        async (_call, holdClock) => {
          const release = holdClock()
          await Bun.sleep(1100)
          release()
          return { value: 'ready' }
        },
        log
      )
      expect(outcome).toMatchObject({ ok: true })
    })
)

test.skipIf(unsupportedBridge)(
  'local capability bridge validates authorization, handles concurrent calls and closes idle connections',
  () =>
    fixture(async (cwd, directory) => {
      let calls = 0
      let socketPath = ''
      let idleClosed: Promise<void> | undefined
      const runner = createNodeCodeRunner({
        cwd,
        directory,
        execute: async (input) => {
          socketPath = input.environment.VELAROS_HOST_SOCKET!
          const token = input.environment.VELAROS_HOST_TOKEN!
          const body = JSON.stringify({ namespace: 'demo', operation: 'read', input: 'hello' })
          expect(await bridgeRequest(socketPath, 'wrong-token', body)).toContain('403')
          expect(await bridgeRequest(socketPath, token, body, '/unknown')).toContain('403')
          expect(await bridgeRequest(socketPath, token, '{}')).toContain('403')
          expect(await bridgeRequest(socketPath, token, '{')).toContain('400')
          const responses = await Promise.all(
            Array.from({ length: 16 }, () => bridgeRequest(socketPath, token, body))
          )
          for (const response of responses) {
            expect(response).toContain('200 OK')
            expect(response).toContain('hello')
          }
          expect(
            await bridgeRequest(socketPath, token, JSON.stringify({ value: 42 }), '/result')
          ).toContain('200 OK')
          const idle = connect(socketPath)
          idleClosed = new Promise<void>((resolve) => idle.once('close', () => resolve()))
          await new Promise<void>((resolve, reject) => {
            idle.once('connect', resolve)
            idle.once('error', reject)
          })
          return { exitCode: 0, signal: null, stdout: '', stderr: '' }
        },
      })
      const outcome = await runner.run(
        request('', { operations: { demo: ['read'] }, timeoutMs: 5000 }),
        async (call) => {
          calls++
          return { value: call.input }
        },
        log
      )
      expect(outcome).toMatchObject({ ok: true, value: 42 })
      expect(calls).toBe(16)
      await idleClosed
      await expect(bridgeRequest(socketPath, '', '{}')).rejects.toThrow()
    })
)

test.skipIf(unsupportedBridge)(
  'local capability bridge cancels pending calls and closes sockets at timeout',
  () =>
    fixture(async (cwd, directory) => {
      let pending: Promise<string> | undefined
      const runner = createNodeCodeRunner({
        cwd,
        directory,
        execute: async (input, _output, signal) => {
          pending = bridgeRequest(
            input.environment.VELAROS_HOST_SOCKET!,
            input.environment.VELAROS_HOST_TOKEN!,
            JSON.stringify({ namespace: 'demo', operation: 'hang', input: null })
          )
          // 连接被取消时可能以 EOF 或 reset 结束；两种情况都必须被回收。
          pending.catch(() => {})
          await new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true })
          )
          return { exitCode: null, signal: null, stdout: '', stderr: '', aborted: true }
        },
      })
      const outcome = await runner.run(
        request('', { operations: { demo: ['hang'] }, timeoutMs: 1000 }),
        () => new Promise(() => {}),
        log
      )
      expect(outcome).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } })
      expect(outcome.pendingCalls).toHaveLength(1)
      await pending?.catch(() => {})
    })
)

test.skipIf(process.platform !== 'win32')(
  'default POSIX executor refuses Windows rather than launching an unowned process',
  () => {
    expect(() =>
      executeNativeNode(
        { source: "throw new Error('must not run')", cwd: process.cwd(), environment: {} },
        log,
        new AbortController().signal
      )
    ).toThrow(expect.objectContaining({ code: 'UNAVAILABLE' }))
  }
)

test.skipIf(!unsupportedBridge)(
  'unsupported Bun HTTP connection handler refuses before host execution',
  () =>
    fixture(async (cwd, directory) => {
      let launched = false
      const runner = createNodeCodeRunner({
        cwd,
        directory,
        execute: async () => {
          launched = true
          throw new Error('must not launch')
        },
      })
      const outcome = await runner.run(request(''), noCalls, log)
      expect(outcome).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
      expect(outcome.error?.message).toContain('HTTP')
      expect(launched).toBe(false)
    })
)
