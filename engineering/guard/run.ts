// 在 Platform 源码仓直接执行，发行版通过 bin 装载编译后的 CLI。
import { runCli } from './cli/index.js'
process.exitCode = (await runCli(process.argv.slice(2))) ?? 0
