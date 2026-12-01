/**
 * VelarOS 产品家族共享资源目录：`VelarOSSharedResources` 与唯一的 `velarosSharedResources`。
 * 只算路径，不建目录、不写盘；只在 Node 里用。
 */

import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

import { AppError } from '@velaros-ai/core/error'

import type { VelarOSSharedResourceStoreOptions } from '../types/options.js'
import { splitAbsolutePathText } from '../utils/platform.js'

/**
 * VelarOS 产品家族共享资源目录：各产品共用的数据、可重新下载的资源、账号会话放在哪，实例是 `velarosSharedResources`。
 * 只算路径，不建目录、不写盘；只在 Node 里用。
 */
export interface VelarOSSharedResourcesApi {
  /** 共享数据的根目录：按平台放在用户数据目录下的 VelarOS 目录；环境变量 VELAROS_SHARED_DATA_ROOT 可指定完整绝对路径覆盖。 */
  dataRoot(options?: VelarOSSharedResourceStoreOptions): string
  /** 共享资源目录：「共享数据根/shared/resources」，只放可以重新下载的安装产物。 */
  resourcesRoot(options?: VelarOSSharedResourceStoreOptions): string
  /** 共享账号会话目录：「共享数据根/shared/account/v1」。 */
  accountRoot(options?: VelarOSSharedResourceStoreOptions): string
}

export class VelarOSSharedResources implements VelarOSSharedResourcesApi {
  public dataRoot(options: VelarOSSharedResourceStoreOptions = {}): string {
    const platform = options.platform ?? process.platform
    const env = options.env ?? process.env
    const homeDirectory = options.homeDirectory ?? homedir()
    const override = env['VELAROS_SHARED_DATA_ROOT']?.trim()
    if (override) {
      if (!splitAbsolutePathText(override, platform))
        throw new AppError('VALIDATION', 'VELAROS_SHARED_DATA_ROOT 必须是目标平台的完整绝对路径。')
      return override
    }

    if (platform === 'win32') {
      const localAppData = env['LOCALAPPDATA']?.trim()
      const appData = env['APPDATA']?.trim()
      return win32.join(
        localAppData || appData || win32.join(homeDirectory, 'AppData', 'Local'),
        'VelarOS'
      )
    }

    if (platform === 'darwin')
      return posix.join(homeDirectory, 'Library', 'Application Support', 'VelarOS')

    const xdgDataHome = env['XDG_DATA_HOME']?.trim()
    return posix.join(xdgDataHome || posix.join(homeDirectory, '.local', 'share'), 'VelarOS')
  }

  public resourcesRoot(options: VelarOSSharedResourceStoreOptions = {}): string {
    return this.sharedPath(options, 'resources')
  }

  public accountRoot(options: VelarOSSharedResourceStoreOptions = {}): string {
    return this.sharedPath(options, 'account', 'v1')
  }

  private sharedPath(options: VelarOSSharedResourceStoreOptions, ...parts: string[]): string {
    const paths = (options.platform ?? process.platform) === 'win32' ? win32 : posix
    return paths.join(this.dataRoot(options), 'shared', ...parts)
  }
}

/** 整个进程只有一份的共享资源目录解析。 */
export const velarosSharedResources: VelarOSSharedResourcesApi = new VelarOSSharedResources()
