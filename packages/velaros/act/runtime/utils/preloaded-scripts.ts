import { ProjectToolsSource } from '@velaros-ai/script'
import type { WorkspaceScript } from '@velaros-ai/script'

import { prompt } from './prompts.generated.js'

export interface PreloadedScript {
  readonly name: string
  readonly module: string
  readonly summary?: string
  readonly exports: readonly string[]
}

const exportPattern = /^export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)|^export\s*\{([^}]+)\}/gmu

/** 提取脚本对模型可见的导出名；不用执行脚本。 */
export function scriptExports(source: string): string[] {
  const names = new Set<string>()
  for (const match of source.matchAll(exportPattern)) {
    if (match[1]) names.add(match[1])
    else if (match[2])
      for (const item of match[2].split(','))
        names.add(item.trim().split(/\s+as\s+/u).pop()!.trim())
  }
  return [...names].filter(Boolean)
}

/** 宿主注册脚本按 preload 选择；绑定项目时默认预加载内置 project-tools。 */
export function selectPreloadedScripts(
  scripts: readonly WorkspaceScript[] | undefined,
  boundProjects: boolean
): PreloadedScript[] {
  const entries = new Map<string, WorkspaceScript>()
  if (boundProjects)
    entries.set('project-tools.js', {
      name: 'project-tools.js',
      content: ProjectToolsSource,
      description: '项目读写、搜索、命令、diff 与文件事务编辑工具',
      preload: true,
    })
  for (const script of scripts ?? []) {
    if (!script || typeof script.name !== 'string' || typeof script.content !== 'string') continue
    if (typeof script.preload === 'boolean' ? script.preload : boundProjects && script.name === 'project-tools.js')
      entries.set(script.name, script)
  }
  return [...entries.values()].map((script) => ({
    name: script.name,
    module: './scripts/' + script.name,
    summary: script.description,
    exports: scriptExports(script.content),
  }))
}

export function preloadedScriptsInstruction(
  promptLanguage: 'en' | 'zh',
  scripts: readonly PreloadedScript[]
): string {
  if (!scripts.length) return ''
  return '\n' + scripts
    .map((script) => {
      const names = script.exports.join(', ')
      return prompt(
        promptLanguage,
        'runtime.node.preloaded-script',
        script.module,
        script.summary ?? '',
        names || '-'
      )
    })
    .join('\n')
}
