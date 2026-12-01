# 0030 退役 Mod 分发与装载

Desktop、Workbench 和 Extension 的本地检出通过 `createRuntime({ modules })` 装配能力。Platform 没有随项目交付的 `.velarmod`。继续维护包格式、安装索引和动态装载会为同一套能力增加一条独立的发布与激活链路。

移除 `bun run mod`、清单解析和 ModStore/Loader，同时收回 daemon 的包记录、装载结果、导入器、启动环境变量，以及客户端和服务端的列出、安装、启停接口。宿主可通过 `bootKernelDaemon({ modules })` 或 `createKernel()` 的模块登记接口提供可信模块定义，Act 宿主继续使用 `createRuntime({ modules })`。模块生命周期、隔离适配器与能力授权仍由所属宿主和 Kernel 负责。守护进程启动时只加载宿主显式提供的定义，旧索引和目录中的文件不会被自动执行或清理。

本机 RPC 方法表收回 `mods.*`，协议从 v2 升至 v3，并重新生成审查快照。外部宿主若曾通过 `modPacks`、`bundledPacks` 或环境变量装载模块，升级时改用显式模块注入，并同步升级客户端与守护进程。旧包和索引留在原位置，需恢复旧装载方式时可回退成套的 v2 客户端、守护进程及宿主配置。

验收覆盖显式模块装配、缺少隔离适配器时的降级、能力调用、协议协商和 wire 快照。Kernel INV-9、INV-10、INV-13 继续沿用现有要求。
