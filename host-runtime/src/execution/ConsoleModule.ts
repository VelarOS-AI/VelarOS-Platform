import { createCapabilityModule } from '@velaros-ai/velaros'
import type { ShellBackgroundTaskRecord } from '@velaros-ai/velaros/execution/contracts'
import type { OperationContext, OperationModuleDefinition } from '@velaros-ai/velaros/kernel'

import { AgentConsoleCapability } from '../contracts/ConsoleCapability.js'

interface ConsoleHost {
  sessionId: string
  owner: 'invocation' | 'workspace'
  confirm?: (command: string, signal: AbortSignal) => Promise<void>
  start: (
    sessionId: string,
    command: string,
    signal: AbortSignal
  ) => Promise<{ task: ShellBackgroundTaskRecord }>
  list: (sessionId: string) => Promise<readonly ShellBackgroundTaskRecord[]>
  read: (
    sessionId: string,
    taskId: string,
    cursor?: number
  ) => Promise<{ text: string; cursor: number; droppedChars: number; status: string }>
  stop: (
    sessionId: string,
    taskId: string
  ) => Promise<{ terminated: boolean; statusAfter: string; message: string }>
}
interface ConsoleTaskSummary {
  taskId: string
  command: string
  status: string
}

function taskSummary(task: ShellBackgroundTaskRecord): ConsoleTaskSummary {
  return { taskId: task.id, command: task.command, status: task.status }
}

/** 会话身份只来自可信宿主或调用上下文。宿主负责工作目录、沙箱和许可。 */
export function createConsoleModule(host: ConsoleHost): OperationModuleDefinition {
  const owner = (call: OperationContext) =>
    host.owner === 'workspace' ? host.sessionId : call.invocation.sessionId
  return createCapabilityModule({
    surface: AgentConsoleCapability,
    instanceId: host.sessionId,
    context: (call) => call,
    implementation: {
      async start(input: { command: string }, call: OperationContext): Promise<ConsoleTaskSummary> {
        call.signal.throwIfAborted()
        if (host.confirm) await host.confirm(input.command, call.signal)
        call.signal.throwIfAborted()
        call.recordEffect('unknown')
        const { task } = await host.start(owner(call), input.command, call.signal)
        call.recordEffect('committed')
        return taskSummary(task)
      },
      async list(call: OperationContext): Promise<ConsoleTaskSummary[]> {
        call.signal.throwIfAborted()
        call.recordEffect('none')
        return (await host.list(owner(call))).map(taskSummary)
      },
      async read(
        input: { taskId: string; cursor?: number },
        call: OperationContext
      ): Promise<{
        text: string
        cursor: number
        droppedChars: number
        status: string
      }> {
        call.signal.throwIfAborted()
        call.recordEffect('none')
        const result = await host.read(owner(call), input.taskId, input.cursor)
        return {
          text: result.text,
          cursor: result.cursor,
          droppedChars: result.droppedChars,
          status: result.status,
        }
      },
      async stop(
        input: { taskId: string },
        call: OperationContext
      ): Promise<{ terminated: boolean; status: string; message: string }> {
        call.signal.throwIfAborted()
        call.recordEffect('unknown')
        const result = await host.stop(owner(call), input.taskId)
        call.recordEffect('committed')
        return {
          terminated: result.terminated,
          status: result.statusAfter,
          message: result.message,
        }
      },
    },
  })
}
