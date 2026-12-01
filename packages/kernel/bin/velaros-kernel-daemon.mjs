#!/usr/bin/env node
// 守护进程可执行入口，将进程环境交给 kernelDaemonProcess。
import { kernelDaemonProcess } from '../dist/serve.js'

await kernelDaemonProcess.run({
  environment: process.env,
})
