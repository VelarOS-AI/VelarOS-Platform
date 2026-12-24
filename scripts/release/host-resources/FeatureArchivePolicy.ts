/** 下载、展开和注册共用边界；插件清单是能力与权限的声明来源。 */
export const PluginLimits = {
  archiveBytes: 512 * 1024 * 1024,
  expandedBytes: 2 * 1024 * 1024 * 1024,
  files: 100_000,
  timeoutMs: 300_000,
} as const

const WindowsDeviceName =
  /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu

/** 包内路径用 / 分段。相同条目在 Windows 和 POSIX 都须能按原名写入。 */
export function isPortableFeaturePath(path: string): boolean {
  return (
    path.length <= 4096 &&
    !/[\\<>:"|?*\p{Cc}]/u.test(path) &&
    path
      .split('/')
      .every((part) => part.length > 0 && !/[. ]$/u.test(part) && !WindowsDeviceName.test(part))
  )
}
