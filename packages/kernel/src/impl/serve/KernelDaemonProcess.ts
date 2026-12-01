// Kernel 守护进程的可运行形态：被 launcher spawn 的那个进程要做的事，全在这一个类里。
// 外部产品通过 @velaros-ai/kernel/client：connect → openCapabilitySession → session.call。
import { Log } from '@velaros-ai/core'

import { KernelVersionAxes } from '../../contract/constants'

import { type BootedKernelDaemonApi, bootKernelDaemon } from './KernelDaemonAssembly'

const log = Log.tag('KernelServe')

/** 可执行文件交进来的进程环境（读的是 KernelEnvironmentVariables 登记过的那几个名字）。 */
export interface KernelDaemonProcessEnvironment {
  /** 变量名 → 值；没设过的名字读出来是 undefined。 */
  readonly [name: string]: string | undefined
}

/** 守护进程可执行文件的唯一能力：按进程环境装配并启动一个 Kernel，然后一直跑着。 */
export interface KernelDaemonProcessApi {
  /** 读环境变量、起守护进程、装信号处理；返回已启动的装配件。装配失败照抛。 */
  run(input: {
    readonly environment: KernelDaemonProcessEnvironment
  }): Promise<BootedKernelDaemonApi>
}

/** 守护进程可执行文件背后的那一件事。 */
export class KernelDaemonProcess implements KernelDaemonProcessApi {
  public async run(input: {
    readonly environment: KernelDaemonProcessEnvironment
  }): Promise<BootedKernelDaemonApi> {
    const { environment } = input
    const kernelVersion = environment.VELAROS_KERNEL_VERSION ?? KernelVersionAxes.kernel

    const booted = await bootKernelDaemon({ kernelVersion })
    booted.installShutdownHandlers()

    const descriptor = booted.daemon.getDescriptor()
    log.info('Kernel 已开始监听', {
      moduleCount: booted.service.handshake().modules.length,
      pid: descriptor.pid,
      protocolVersion: descriptor.protocolVersion,
      version: kernelVersion,
    })
    return booted
  }
}

/** 守护进程可执行文件用的单例；`bin/velaros-kernel-daemon.mjs` 只调它的 `run`。 */
export const kernelDaemonProcess: KernelDaemonProcessApi = new KernelDaemonProcess()
