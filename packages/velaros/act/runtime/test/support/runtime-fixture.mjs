import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { localContextStorage } from '@velaros-ai/context/node'

import { createRuntime } from '../../../../dist/act/runtime/index.js'
import { createNodeExecutionEnvironment } from '../../../../dist/act/runtime/node.js'
import { createLocalShellHost } from '../../../../dist/execution/local.js'

/** 测试显式拥有的执行身份；生产宿主必须按其真实权限域绑定。 */
export const testBinding = Object.freeze({
  executionIdentity: 'runtime-test-process',
  authorizationScope: 'runtime-test-full-access',
})

/** 准备升级前已归档的工作笔记，生产脚本不再有写入口。 */
export function seedArchivedNote(session, input) {
  return session.memory.update(input, new AbortController().signal)
}

/** 驱动关闭了模型入口的内部整理测试，使请求仍发生在真实脚本边界。 */
export async function createContextTestRuntime(options, execution) {
  const object = { type: 'object', additionalProperties: true }
  const operation = (summary, run) => ({
    summary,
    input: object,
    output: object,
    effects: 'none',
    allowedModes: ['execute'],
    run,
  })
  const runtime = await createTestRuntime(
    {
      ...options,
      modules: [
        ...(options.modules ?? []),
        {
          binding: {
            moduleId: 'test:context-fixture',
            instanceId: 'context-fixture',
            generation: 1,
            schemaRevision: '1',
          },
          summary: 'Context maintenance test fixture',
          operations: {
            organize: operation('Schedule test maintenance', (input, call) =>
              runtime.maintenance.request(call.invocation.sessionId, input, call.signal)
            ),
            update: operation('Seed a work note', (input, call) =>
              runtime.getSession(call.invocation.sessionId).memory.update(input, call.signal)
            ),
          },
        },
      ],
    },
    execution
  )
  return runtime
}

/** 为机制测试提供真实 Node 进程；领域能力与持久存储由每个测试明确装配。 */
export async function createTestRuntime(options, execution = {}) {
  if (options.node || options.runner)
    return createRuntime({ binding: testBinding, promptLanguage: 'zh', ...options })
  const directory = await mkdtemp(join(tmpdir(), 'velaros-runtime-test-node-'))
  const cwd = execution.cwd ?? process.cwd()
  const host = createLocalShellHost({
    cwd,
    processConfinement: { mode: 'danger-full-access' },
  })
  const resource = {
    async close() {
      await host.dispose()
      await rm(directory, { recursive: true, force: true })
    },
  }
  try {
    return await createRuntime({
      binding: testBinding,
      promptLanguage: 'zh',
      ...options,
      node: createNodeExecutionEnvironment({ cwd, directory, host }),
      resources: [...(options.resources ?? []), resource],
    })
  } catch (error) {
    await resource.close()
    throw error
  }
}

/** 每次打开独立连接，恢复测试不借用已关闭的 SQLite 句柄。 */
export async function createTestStorage(directory) {
  await mkdir(directory, { recursive: true })
  return localContextStorage({ path: join(directory, 'context.sqlite') })
}
