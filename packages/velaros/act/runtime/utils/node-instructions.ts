import { CodeSurfaceLimits, NodeEnvironmentVariables, ProjectToolsSource } from '@velaros-ai/script'

import { prompt } from './prompts.generated.js'

/** 基础运行说明与工作区任务无关；任务方法和领域合同由宿主工作区提供。 */
export function nodeRuntimeInstructions(promptLanguage?: 'en' | 'zh'): string {
  return [
    prompt(promptLanguage, 'runtime.node.esm'),
    prompt(promptLanguage, 'runtime.node.process-state'),
    prompt(
      promptLanguage,
      'runtime.node.timeout',
      CodeSurfaceLimits.timeoutMs,
      CodeSurfaceLimits.maxExecutionTimeoutMs
    ),
    prompt(promptLanguage, 'runtime.node.inventory'),
    prompt(promptLanguage, 'runtime.node.capabilities', NodeEnvironmentVariables.directory.name),
    prompt(promptLanguage, 'runtime.node.project-tools', ProjectToolsSource.trim()),
  ].join('\n')
}
