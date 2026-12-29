import {
  PythonModuleBindings,
  CodeSurfaceLimits,
  NodeEnvironmentVariables,
  NodeExecutionLimits,
} from '@velaros-ai/script'

import { executionLanguages } from './script-protocol.js'
import { prompt } from './prompts.generated.js'

/** 基础运行说明与工作区任务无关；任务方法和领域合同由宿主工作区提供。 */
export function nodeRuntimeInstructions(
  promptLanguage?: 'en' | 'zh',
  python = false,
  interpreters?: readonly string[],
  modules: readonly string[] = []
): string {
  const members = python
    ? [
        ...Object.entries(PythonModuleBindings)
          .filter(([, names]) => names.some((name) => modules.includes(name)))
          .map(([member]) => member),
        'environment',
      ]
    : []
  if (members.includes('project')) members.push('files')
  return [
    prompt(promptLanguage, 'runtime.node.esm'),
    ...(interpreters?.includes('bash') ? [prompt(promptLanguage, 'runtime.node.bash')] : []),
    ...(python ? [prompt(promptLanguage, 'runtime.node.python')] : []),
    ...(members.length
      ? [prompt(promptLanguage, 'runtime.node.bindings', members.join(', '))]
      : []),
    ...(interpreters
      ? [
          prompt(
            promptLanguage,
            'runtime.node.interpreters',
            executionLanguages({ python, interpreters }).join(', '),
            CodeSurfaceLimits.pipeSteps,
            NodeExecutionLimits.previewChars
          ),
        ]
      : []),
    prompt(promptLanguage, 'runtime.node.process-state'),
    prompt(
      promptLanguage,
      'runtime.node.timeout',
      CodeSurfaceLimits.timeoutMs,
      CodeSurfaceLimits.maxExecutionTimeoutMs
    ),
    prompt(promptLanguage, 'runtime.node.inventory'),
    prompt(promptLanguage, 'runtime.node.capabilities', NodeEnvironmentVariables.directory.name),
    prompt(promptLanguage, 'runtime.node.session-scripts'),
  ].join('\n')
}
