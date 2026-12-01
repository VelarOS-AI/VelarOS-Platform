# Core 不变量

| 编号 | 不变量 | 检验方式 | 检验器 |
| --- | --- | --- | --- |
| INV-1 | 基础层保持无领域语义 | 测试 | `test/core-boundary.test.ts` |
| INV-2 | 已登记的浏览器入口不加载 Node 内置模块 | 门禁 | `check:module-ownership` |
