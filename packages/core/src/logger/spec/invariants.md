# 日志不变量

| 编号 | 不变量 | 检验方式 | 检验器 |
| --- | --- | --- | --- |
| INV-1 | 根入口的值依赖链可在浏览器加载；文件输出端从 Node 入口提供 | 门禁 | `check:module-ownership` |
| INV-2 | 日志错误继承 Core 的 AppError 并保留原因 | 测试 | `test/logger-runtime.test.ts` |
