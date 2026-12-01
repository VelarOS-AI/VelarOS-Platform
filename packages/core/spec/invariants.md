# Core 不变量

| 编号 | 不变量 | 检验方式 | 检验器 |
| --- | --- | --- | --- |
| INV-1 | 基础层保持无领域语义 | 测试 | `test/core-boundary.test.ts` |
| INV-2 | 已登记的浏览器入口不加载 Node 内置模块 | 门禁 | `check:module-ownership` |
| INV-3 | 发送进程树信号和实际退出分别确认，Windows 进程树控制命令有时限 | 测试 | `test/node-process-control.test.ts` |
| INV-4 | 有界字节读取按实际输入计数，超限或取消时发起关闭并保留原始失败原因 | 测试 | `test/read-bounded-bytes.test.ts` |
| INV-5 | PID 探测区分找到、系统确认不存在、权限不足和其他错误 | 测试 | `test/node-process-control.test.ts` |
