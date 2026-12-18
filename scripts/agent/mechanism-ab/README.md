# 同宿主机制对照

在冻结的正式 Runtime 上比较脚本动作、逐工具动作、模型辅助上下文维护和完成复核。所有尝试保留原始请求、功能判分、生成产物及上游账本，完整交付另作人工核对。

## 使用

完整预检和实验运行需要提供 `/bin/sh` 的 POSIX 环境。

先构建并复制 Runtime 及其依赖到独占目录，生成 `manifest.json` 的相对文件路径到 SHA-256 映射。执行器、判分器和源清单必须在正式实验前冻结。凭据文件结构为 `{ "chat": { "apiKey": "…", "baseURL": "…" } }`，保留在公开证据目录之外。

```sh
node --test scripts/agent/mechanism-ab/preflight.test.mjs
node scripts/agent/mechanism-ab/run.mjs /absolute/frozen-runtime /absolute/new-output /absolute/private-credentials.json development
node scripts/agent/mechanism-ab/run.mjs /absolute/frozen-runtime /absolute/new-output /absolute/private-credentials.json validation
```

`development` 使用可重复调试的夹具。`validation` 使用两项预先冻结的任务、两次重复和交错顺序。任务一旦曝光，重跑按诊断记录，不能再当作独立未见样本。

在最后一个参数后追加 `history`，以相同脚本接口比较常规准备、显式延后和关闭维护三组。缺省保留原动作对照组。每阶段记录首段可见文本、完成事件和流关闭的墙钟耗时，未收到相应事件时留空。每阶段保存任务账本快照，同一任务跨阶段的计数会累计，汇总时按 taskId 取末次。供应商结算等待单独计时。

## 判读

- 模型、窗口、输出、请求、时间和参考费用预算由 `run.mjs` 的配置冻结。费用是比较参考值，不代表供应方账单；没有 usage 的请求保持未知。
- 逐工具接口仍允许 `runCommand` 执行脚本和批处理。关闭模型辅助维护仍保留确定性引用回退。接口说明和审计历史包装差异必须与结果同时披露。
- 每阶段在任务副本上独立运行功能判分。正常完成且所有阶段通过只是自动条件；原始需求中的文档、示例和行为边界仍须人工检查。
- 客户端取消后先关闭宿主、归档校验并回收执行根，再等待该尝试的上游请求结算。等待失败时停止下一组派发；未知用量不变成零。执行耗时与等待结算时间分别记录。
- 模型辅助维护没有实际触发时，该消融没有机制效果证据。请求未派发、预算拒绝和未知费用都保留，不能删除失败组或只选最好结果。
