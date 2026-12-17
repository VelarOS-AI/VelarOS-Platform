import type { WorkspaceScriptEntry } from '@velaros-ai/script'

/** 将当前会话可导入的预加载脚本原文交给模型，目录路径仍只由执行索引公布。 */
export function selectPreloadedScripts(entries: readonly WorkspaceScriptEntry[]) {
  return entries
    .filter((entry) => entry.preload)
    .map(({ module, summary, exports, source }) => ({ module, summary, exports, source }))
}
