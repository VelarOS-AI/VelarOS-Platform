import type { Nullable } from './ConversationContracts.js'
/** 当前安装平台要求的更新元数据与包格式。 */
export function expectedUpdateFiles(platform: string): Nullable<{
  readonly metadata: string
  readonly packageFormat: string
}> {
  switch (platform) {
    case 'darwin':
      return { metadata: 'latest-mac.yml', packageFormat: 'zip' }
    case 'win32':
      return { metadata: 'latest.yml', packageFormat: 'zip' }
    case 'linux':
      return { metadata: 'latest-linux.yml', packageFormat: 'appimage' }
    default:
      return null
  }
}
