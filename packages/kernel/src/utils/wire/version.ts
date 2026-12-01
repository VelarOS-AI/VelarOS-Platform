/**
 * Kernel wire 协议主版本号，等于 `KernelVersionAxes.protocol`。
 *
 * 版本常量与握手和能力 schema 分开，避免循环依赖。
 */
import { KernelVersionAxes } from '../../contract/constants'

/** 本机 RPC 的 wire 协议主版本；两端必须完全相同。 */
export const KernelProtocolVersion = KernelVersionAxes.protocol
