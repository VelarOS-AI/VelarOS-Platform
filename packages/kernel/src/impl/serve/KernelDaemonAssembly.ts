import { Log } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import { toOptional } from '@velaros-ai/core/utils/nullish'

import { KernelVersionAxes } from '../../contract/constants'
import type {
  KernelClientAccessBroker,
  KernelModuleDefinition,
  KernelModuleIsolationAdapter,
  KernelPermissionBroker,
} from '../../contract/requires'
import type { KernelDaemonPaths } from '../../types/kernel'
import { partitionDaemonModules } from '../../utils/serve/assembly'
import { installKernelShutdownSignalHandlers } from '../../utils/serve/daemon-process'
import { KernelClient, type KernelClientApi } from '../client/KernelClient'
import { KernelModuleHost } from '../runtime/KernelModuleHost'

import { AllowLoadedKernelClientAccessBroker } from './AllowLoadedKernelClientAccessBroker'
import { InProcessKernelTransport } from './InProcessKernelTransport'
import { KernelLocalDaemon, type KernelLocalDaemonApi } from './KernelLocalDaemon'
import { KernelService, type KernelServiceApi } from './KernelService'

const log = Log.tag('KernelBoot')

/** 装配一个 Kernel 守护进程要交进来的东西。 */
export interface KernelDaemonAssemblyOptions {
  /** 宿主认的模块 API 版本；不给取合同里的当前版本。 */
  readonly apiVersion?: number
  /** 握手里回显的内核版本号。 */
  readonly kernelVersion: string
  /** 宿主显式提供的模块定义。 */
  readonly modules?: readonly KernelModuleDefinition[]
  /** descriptor、锁与 socket 的落点；不给就用缺省的运行目录。 */
  readonly paths?: KernelDaemonPaths
  /** 本次装配带进来的隔离适配器；模块声明的隔离形态对不上就装不起来。 */
  readonly isolationAdapters?: readonly KernelModuleIsolationAdapter[]
  /** 宿主自己的能力权限策略；安全缺省仍是 deny-all。 */
  readonly permissionBroker?: KernelPermissionBroker
  /**
   * 判外部 Client 的 `capability.session.open`。
   * 不给时：交了模块就默认「已装载即可绑」，没交模块则是 deny-all。
   */
  readonly clientAccessBroker?: KernelClientAccessBroker
}

export type { KernelDaemonAssemblyOptions as BootKernelDaemonOptions }

/** 装配好的 Kernel 进程、服务面及其生命周期。 */
export interface BootedKernelDaemonApi {
  /** 本机守护进程。 */
  readonly daemon: KernelLocalDaemonApi
  /** 这个进程对外的服务面。 */
  readonly service: KernelServiceApi
  /** 起服务面与守护进程；守护进程起不来时会先回收服务面再把原错误抛出去。 */
  start(): Promise<void>
  /** 停守护进程与服务面。 */
  stop(): Promise<void>
  /** 在常见终止信号上挂停机动作；返回摘掉这些监听器的函数。 */
  installShutdownHandlers(): () => void
  /**
   * 建一个不过网络的进程内客户端。
   *
   * 走的是和本机 RPC 完全相同的一条调用路径（INV-9），只是不做序列化；能力会话按这条传输
   * 记账，客户端一丢，绑过的能力全部失效。
   */
  createClient(): KernelClientApi
}

/** 一个 Kernel 进程的装配件。 */
export class KernelDaemonAssembly implements BootedKernelDaemonApi {
  public readonly daemon: KernelLocalDaemonApi
  public readonly service: KernelServiceApi

  public constructor(options: KernelDaemonAssemblyOptions) {
    const isolationAdapters = options.isolationAdapters ?? []
    const { activatable: modules, skipped } = partitionDaemonModules(
      options.modules ?? [],
      isolationAdapters
    )
    for (const { manifest } of skipped) {
      log.warn('隔离适配器缺失，跳过该模块', {
        isolation: manifest.isolation,
        moduleId: manifest.id,
      })
    }
    const host = new KernelModuleHost({
      apiVersion: options.apiVersion ?? KernelVersionAxes.moduleApi,
      permissionBroker: toOptional(options.permissionBroker),
      isolationAdapters,
    })
    if (modules.length > 0) {
      host.registerModules(modules)
    }
    const clientAccessBroker =
      options.clientAccessBroker ??
      (modules.length > 0 ? new AllowLoadedKernelClientAccessBroker(host) : undefined)
    this.service = new KernelService({
      host,
      kernelVersion: options.kernelVersion,
      clientAccessBroker: toOptional(clientAccessBroker),
    })
    this.daemon = new KernelLocalDaemon({
      paths: options.paths,
      service: this.service,
    })
  }

  public async start(): Promise<void> {
    await this.service.start()
    try {
      await this.daemon.start()
    } catch (error) {
      try {
        await this.service.dispose()
      } catch (disposeError) {
        throw AppError.withFields(
          'UNAVAILABLE',
          'Kernel daemon 启动失败，且回收 Kernel service 时再次失败。',
          { errors: [error, disposeError] }
        )
      }
      throw error
    }
  }

  public async stop(): Promise<void> {
    await this.daemon.dispose()
    await this.service.dispose()
  }

  public installShutdownHandlers(): () => void {
    return installKernelShutdownSignalHandlers(() => this.stop())
  }

  public createClient(): KernelClientApi {
    return new KernelClient(new InProcessKernelTransport(this.service))
  }
}

/** 装配并启动一个 Kernel 进程。 */
export async function bootKernelDaemon(
  options: KernelDaemonAssemblyOptions
): Promise<BootedKernelDaemonApi> {
  const assembly = new KernelDaemonAssembly(options)
  await assembly.start()
  return assembly
}
