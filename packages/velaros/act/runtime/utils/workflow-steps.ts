import type { VelarosRuntimeOptions } from '../contract/requires.js'
import type { WorkflowStage } from '../types/inventory.js'

import { prompt } from './prompts.generated.js'

const routes = {
  low: {
    orient: 'runtime.workflow.orient.depth.low',
    investigate: 'runtime.workflow.investigate.depth.low',
    execute: 'runtime.workflow.execute.depth.low',
  },
  medium: {
    orient: 'runtime.workflow.orient.depth.medium',
    investigate: 'runtime.workflow.investigate.depth.medium',
    verify: 'runtime.workflow.verify.depth.medium',
  },
  high: {
    orient: 'runtime.workflow.orient.depth.high',
    investigate: 'runtime.workflow.investigate.depth.high',
    verify: 'runtime.workflow.verify.depth.high',
  },
  xhigh: {
    orient: 'runtime.workflow.orient.depth.high',
    investigate: 'runtime.workflow.investigate.depth.xhigh',
    execute: 'runtime.workflow.execute.depth.xhigh',
    verify: 'runtime.workflow.verify.depth.xhigh',
  },
  max: {
    orient: 'runtime.workflow.orient.depth.max',
    investigate: 'runtime.workflow.investigate.depth.max',
    execute: 'runtime.workflow.execute.depth.max',
    verify: 'runtime.workflow.verify.depth.max',
    finish: 'runtime.workflow.finish.depth.max',
  },
} as const satisfies Record<
  NonNullable<VelarosRuntimeOptions['executionDepth']>,
  Partial<Record<WorkflowStage, Parameters<typeof prompt>[1]>>
>

/** 只渲染当前深度的工作流指令。 */
export function workflowSteps(
  language: 'en' | 'zh',
  depth: NonNullable<VelarosRuntimeOptions['executionDepth']>
): Partial<Record<WorkflowStage, string>> {
  return Object.fromEntries(
    Object.entries(routes[depth]).map(([stage, id]) => [stage, prompt(language, id)])
  )
}
