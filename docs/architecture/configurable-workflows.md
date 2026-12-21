# 可定制工作流

Runtime 按真实会话装配能力、执行协议和工作流。工作流给模型选路，能力授权、调用回执和完成检查由 Runtime 执行。

## 宿主接口

`createRuntime({ workflow })` 接收一个同步选择函数。它收到 `sessionId`、`kind`、`depth` 和 `language`，在该会话启动时选定一份工作流。类型包括主任务 `main`、业务子任务 `worker`、取证 `search` 和上下文整理 `maintenance`。

| 配置 | 行为 |
| --- | --- |
| 省略或返回 `undefined` | 按任务类型和深度使用默认工作流 |
| `mode: 'extend'` | 保留标准流程。按阶段改指引，按 ID 移除选路分支，增加本流程专用分支 |
| `mode: 'replace'` | 使用宿主给的阶段指引和分支。宿主可以在开放的阶段中安排一套完整流程 |
| `registerWorkflow(id, provider)` | 继续按帧发布动态业务分支，例如 Desktop 当场可用的 Feature 和人员。替换模式使用自有树，动态资源可通过本运行时的模块调用获取 |

阶段依次是定向、调查、执行、核验、收尾。阶段文案可以设为 `null`，隐藏该阶段的工作指引。挂载的模块目录仍按真实授权和协议生成。外部可以通过受支持的模块与宿主端口提供业务能力，分支中的 `use` 只引用当时实际授权的操作。

```ts
const runtime = await createRuntime({
  ...options,
  workflow: ({ kind, depth, language }) => {
    if (kind !== 'main') return
    const zh = language === 'zh'
    return {
      stages: {
        verify: zh
          ? depth === 'low' ? '核对本次交付物。' : '在实际入口执行相关检查。'
          : depth === 'low' ? 'Check the requested deliverable.' : 'Verify the actual entry point.',
      },
    }
  },
})
```

深度是选择函数的输入，沿用目前的五档默认值。通常用同一份流程微调阶段，只有任务的入口、证据和收尾规则都需要独立定义时才采用替换模式。主线在各档深度都按真实授权展示协作。默认执行阶段会提示主动分工，替换该阶段后由宿主定义分工规则。业务子任务沿用父会话深度，不再派发业务子任务。搜索和整理都可以有各自的工作指引。原生整理只使用阶段文案，其固定材料接口无需选路分支。授权证据、固定整理快照、审批、预算和最终交付协议始终由各自运行器管理。

## 宿主采用与验证

产品负责自己的调度、定向、资源和交付。定时任务产品可以把普通写作和审查配置成独立会话流程，再由产品侧测试触发、取消和重启恢复。项目产品可以在默认主流程上加入代码索引、连续文本目标、事务和实际核验。产品自己的任务记录与计划由其宿主保存。

扩展或替换的收益以冻结候选的真实任务对照验证。记录最终验收、模型调用数、无效调用、修改范围和耗时。Runtime 的长期约束和测试入口见 [Runtime 不变量](../../packages/velaros/act/runtime/invariants.md)。
