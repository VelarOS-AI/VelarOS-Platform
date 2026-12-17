import type { WorkspaceScriptEntry } from '@velaros-ai/script'

/** 只推荐实际存在的文件。项目绑定决定是否默认推荐项目工具。 */
export function selectPreloadedScripts(
  entries: readonly WorkspaceScriptEntry[],
  boundProjects: boolean
) {
  return entries
    .filter(
      (entry) => entry.preload && (boundProjects || entry.module !== './scripts/project-tools.js')
    )
    .map(({ module, summary, exports }) => ({ module, summary, exports }))
}
