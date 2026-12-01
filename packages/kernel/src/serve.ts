// 门面：`@velaros-ai/kernel/serve` —— serve 部署组合（宪章 §15.3）。
//
// 内核本体（模块宿主、能力寻址、权限、事件、状态、wire 协议）住在根入口 `@velaros-ai/kernel`；
// 本入口提供本机守护进程装配、进程启动与共享 Runtime 更新。
export { bootKernelDaemon } from './impl/serve/KernelDaemonAssembly'
export { kernelDaemonProcess } from './impl/serve/KernelDaemonProcess'
export { createKernelLauncher } from './impl/serve/KernelLauncher'
export { createKernelUpdater } from './impl/updater/KernelUpdater'
