import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { CodeRunnerApi } from '../contract/requires.js'
import type { CodeRunDispatch, CodeRunOutcome, CodeRunRequest } from '../types/runner.js'
import { executeNativeNode } from '../utils/native-process.js'

import { createNodeCodeRunner, type NodeCodeRunnerApi } from './NodeCodeRunner.js'

/** Node 宿主使用同一共享运行器，仅提供子进程通信与回收。 */
class NodeSubprocessCodeRunner implements CodeRunnerApi {
  public readonly environment = 'node' as const
  public readonly cwd = process.cwd()
  private readonly runner = createNodeCodeRunner({
    cwd: process.cwd(),
    directory: join(tmpdir(), `velaros-script-${process.pid}`),
    execute: executeNativeNode,
  })

  public observationSupport(): ReturnType<NodeCodeRunnerApi['observationSupport']> {
    return this.runner.observationSupport()
  }

  public run(
    request: CodeRunRequest,
    dispatch: CodeRunDispatch,
    onLog: (line: string) => void,
    signal?: AbortSignal,
    onDecision?: (event: {
      readonly handoff: boolean
      readonly state?: unknown
      readonly data?: unknown
    }) => void
  ): Promise<CodeRunOutcome> {
    return this.runner.run(request, dispatch, onLog, signal, onDecision)
  }
}

/** Node 宿主的默认隔离运行器；部署认证由宿主完成。 */
export const nodeSubprocessCodeRunner: CodeRunnerApi = new NodeSubprocessCodeRunner()
/** 默认运行器不代表宿主已完成正式部署验收。 */
export const NodeSubprocessRunnerIsReleaseReady: false = false
