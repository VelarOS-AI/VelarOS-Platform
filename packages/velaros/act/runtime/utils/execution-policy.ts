// 通用任务的执行偏好由 Platform 统一定义，不改变模型参数或工具权限。
import type { VelarosRuntimeOptions } from '../contract/requires.js'
import type { InstructionAudience } from '../types/instructions.js'

import { prompt } from './prompts.generated.js'

const DepthPolicies = {
  low: 'runtime.depth.low',
  medium: 'runtime.depth.medium',
  high: 'runtime.depth.high',
  xhigh: 'runtime.depth.xhigh',
  max: 'runtime.depth.max',
} as const satisfies Record<NonNullable<VelarosRuntimeOptions['executionDepth']>, string>

/** 只生成所选档位；全貌限定在任务范围，专项会话保留自己的有界流程。 */
export function executionPolicy(
  depth: VelarosRuntimeOptions['executionDepth'],
  audience: InstructionAudience,
  promptLanguage?: 'en' | 'zh'
): string {
  if (audience === 'auxiliary') return ''
  const selected = depth ?? 'medium'
  return [
    prompt(
      promptLanguage,
      'runtime.policy.heading',
      selected,
      prompt(promptLanguage, DepthPolicies[selected])
    ),
    prompt(promptLanguage, 'runtime.policy.principles'),
    selected === 'low' || selected === 'medium'
      ? prompt(promptLanguage, 'runtime.policy.delegation-light')
      : prompt(promptLanguage, 'runtime.policy.delegation-deep'),
    prompt(promptLanguage, 'runtime.policy.delegation-scope'),
    audience === 'worker'
      ? prompt(promptLanguage, 'runtime.policy.worker')
      : prompt(promptLanguage, 'runtime.policy.main'),
    prompt(promptLanguage, 'runtime.policy.verification'),
    prompt(promptLanguage, 'runtime.policy.evidence'),
  ].join('\n')
}
