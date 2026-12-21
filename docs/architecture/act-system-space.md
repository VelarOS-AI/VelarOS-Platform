# Act 模型自管理空间

正式入口为 `velaros:system`，按当前会话装配与授权导出 `modules`、`goal`、`memory`、`materials`、`store`、`programs`、`environment` 和 `executions`。实际操作、声明和模板见 [Act 目录](../../packages/velaros/act/README.md)。

## 职责与装配

模型在执行协议的 `plan` 选项维护任务进度，通过 `goal` 读取目标。`materials` 按引用读取输入、源码、执行结果和回执。Runtime 按容量调度上下文整理。具备目录发现且没有固定工作流引用时，系统成员 store、programs、environment、goal、executions 和专用模块 velaros:devtools、velaros:cdp 只在 onDemand 列出名字。动态工作流单独携带当轮需要的操作。授权仍由实际调用处核对。整理支线不开放 executions。

宿主通过 `prepareSession` 返回 `memory`。`primary` 仅在单库时允许默认写入，设为 `null` 时始终要求明确指定，`scopes` 给出实际允许访问的项目、用户或人员。每份归属可以使用现有 Markdown 作用域或宿主的 `SessionMemoryPort`。子任务独立绑定，搜索和整理不读取长期记忆。

```ts
prepareSession: async ({ parentSessionId }) => parentSessionId === null ? {
  memory: { primary: "project", scopes: { project: store.scope(projectId) } },
} : {}
```

## 模型操作

`modules.list` 分页列出完整授权包。`modules.search({query,module})` 可按公开包名精确限定范围，省略 module 时查全部授权包。未授权包与不存在的包均返回空页。在本次授权的可调用操作中按精确名称、名称片段、操作说明和模块信息排序，每页默认 5 项、最多 20 项。命中包含公开模块、操作名、效果、可用模式及简单对象可确定的顶层必填参数。精确命中公开操作时，不限包名也能获取 inputGuide。先按授权过滤并分页，再生成签名和入参说明。每项 2400 字符，每页共 4800 字符。超出单项预算先折叠嵌套类型，保留共同规则和完整顶层参数，仍过长则省略。没有确定的顶层必填项时省去 required，组合约束以声明为准。参数指南按不可变描述对象缓存，检索结果和授权不缓存。将结果的 module 和 operation 传给 `modules.describe({module,exports:[operation]})` 即可读取精确合同。搜索与清单不会请求模型或增加授权。

`describe` 对整包与指定导出统一采用显式模板请求。operations 仅保留 effects、allowedModes，系统成员不再重复正文与模板。声明包含实际输入与回执类型。

`memory.recall({ query, scope })` 只查指定归属，不可用时不改查其他库。多库省略 `scope` 时排除标记了 `explicitRecall` 的端口。用户明确要求记住时用 `memory.save({ text, scope })`，多库新增必须传入目标归属，给召回的 `id` 可修改原条目。用户要求忘记时用 `memory.remove({ id })`。保存和删除只在 execute 中调用。

当前任务按提供的引用使用 `materials.read`。找不到引用时用 `materials.list`，已替代的执行结果用 `materials.release` 释放展示。源码和调用回执沿用原始任务授权。

操作、参数和示例均由当前会话的实际授权合同提供。用 `modules.describe({ module: "velaros:system", exports: ["memory"], template: true })` 查记忆合同和示例。
## 整理发布

整理支线通过生成合同中的 context-materials.list/read/submit 读取固定父快照并提交 `ContextPatch`。支持原生工具的模型默认使用数据协议，完整响应及整批参数校验后执行材料操作，不接受源码或启动进程。显式选择 `maintenance.execution: 'script'` 时，才通过受限脚本调用这些操作并检查程序。notes 项只允许 `{ref,summary?,resident?}`。ref 绑定当前不可变笔记版本；派生摘要标注 model-interpretation，主模型改写原笔记后该摘要自动失效。

输入摘要保留已确认约束；卷叙事保留来源、未解事项和否定尝试；观察补丁只修改已认可的输出展示 AST 元数据并重投影已有结果。主模型的笔记正文、任务计划以及原始用户输入保持各自归属。

ContextMaintenanceState 在临时事务视图里组装完整候选五区及图片，检查必需内容、保护引用和版本，并使用父 ProviderRequestCompiler 计量；最后 CAS 一次发布。取消、冲突或预算失败不发布候选。Runtime 回传失败和缺口，再按现有策略降级或阻塞。

## 包投影与真实调用链

`SystemMembers` 登记 system 成员及可绑定的模块身份，SystemModules 装配对应模块，SystemCatalog 按当前会话授权返回实际包映射。memory 使用唯一生成合同。模型发现和派发共用宿主为当前会话绑定的作用域。store 根据创建、写入或只读授权选择合同投影；声明、模板、发现与执行绑定共用当前投影。

实际链路：ScriptAct 完整响应预检，KernelScriptSession 使用当前包投影检查脚本，宿主执行口调用 KernelInvocationPort，Kernel 校验 schema、模式、权限和绑定代次，材料操作调用 ContextMemory，记忆操作调用授权的长期记忆端口，调用回执持久化，下一请求由 Runtime 组帧。

output 在 `velaros`，input/blobs 在 `velaros:program`。绑定释放、权限调整、完整运行诊断与恢复由宿主生命周期负责。

## 合同与验证

各模型面的合同版本由生成的 `contract/surface.ts` 给出；模块挂载代际由各自 `contract/constants.ts` 维护，两者不混用。系统操作通过当前 `velaros:system` 成员访问，持久原文通过 materials.read 读取。

源码、合同与验证入口见 [System 模块](../../packages/velaros/act/system/README.md) 和 [Act 目录](../../packages/velaros/act/README.md)。

## 长期记忆与工作记忆

宿主实例资源接入：

```ts
const store = createMemoryStore({root: '/absolute/path/to/memory'});
const runtime = await createRuntime({
  storage, runner, modules, model,
  memory: sessionId => store.scope(hostScopeFor(sessionId))
});
```

作用域由宿主绑定，模型只能选择已授权的 user、person 或 project。召回结果为 `{status,items}`，条目带归属、含归属前缀的 ID 和正文。跨库优先正文完全相同，再比较整句包含和主题词命中。相关性相同时，按库内名次交错，首选归属打破同名次的平局。合并后最多交付 8 条。单库故障在组合查询中报告 partial，全部不可用报告 unavailable。

长期库不会自动全文进入请求。主模型可在 execute 中按需召回并 output，结果通过既有租约回收；需要持续查看时可将 recall 放入 observe。整理工具可以整理已召回材料的展示，主线通过 save/remove 显式变更长期库。另行授权的[本地自动记忆流程](core-and-storage.md#memory)只处理根用户的确定原句。支线需要某条记忆时，由主线将已召回材料显式分享。

## 持久 store 与共享

store 是一组持久 JSON 对象、访问授权和变更订阅。Agent 可以使用多个 store，一个 store 可以被多个获准 Agent 使用。空间以不可变 id 标识，名称只用于理解用途；创建时自动保存，关闭脚本、回收上下文和结束任务都不删除对象。

模型的唯一入口是 `import {store} from 'velaros:system'`：

| 操作 | 输入 | 返回 |
| --- | --- | --- |
| create | `{name,description?}` | 空间描述及 access，包含稳定 id |
| list | `{active?,after?,limit?}` | 获配空间的 `{items,nextAfter}` |
| keys | `{store,prefix?,after?,limit?}` | 对象元数据的 `{items,nextAfter}` |
| get | `{store,key}` | 当前对象，或未创建时的 null |
| set | `{store,key,baseRevision,value,event?}` | 提交后的对象 |
| remove | `{store,key,baseRevision}` | 删除墓碑，保留递增版本 |
| watch | `{store,keys?,prefixes?}` | 该空间订阅的 `{revision,after,keys,prefixes}` |

get/list/keys/events/read 可用于 observe；create/set/remove/watch/subscribe/ack/publish/share 只在 execute。set 是完整替换，创建新键的 baseRevision 为 0，后续更新使用对象的当前 revision。提交核对空间、键、读写授权及 baseRevision；写冲突需要重新读取判断，相同版本写入相同值不制造新变化。

execute 示例：

```js
import {output} from 'velaros';
import {store} from 'velaros:system';
const work = await store.create({name:'登录改造',description:'共享调查、实现和验证信息'});
await store.set({store:work.id,key:'plan',baseRevision:0,value:{goal:'修复登录恢复',status:'investigating'}});
await store.watch({store:work.id,prefixes:['findings/','verification/']});
output(work);
```

后续脚本使用返回的实际 id；`store.list` 也能在重建会话后发现它。observe 中调用 `store.get({store:id,key:'plan'})`，通过 output 选择每轮真正需要的正文。

子任务直接继承父任务的空间（ADR 0018）：派发只写任务，子任务每次运行都拿到父任务此刻能用的全部空间与同样的读写范围。

```js
import {start} from 'velaros:agents';
const job = await start({task:'调查登录状态恢复并将结论写入 findings/'});
```

父任务能建空间，子任务也能建，建的归子任务自己；续跑时按父任务当时的空间重新继承。搜索和整理保留专项能力。

宿主配置主线的空间边界及跨主线授权：

```ts
const runtime = await createRuntime({
  storage, runner, modules, model,
  stores: sessionId => ({
    scope: hostProjectId(sessionId),
    create: true,
    grants: hostStoreGrants(sessionId)
  })
});
```

scope 是宿主控制的租户或项目边界，store.id 是该边界内的具体空间。默认 scope 为 `session:<id>`；主线默认拥有自己创建的空间，访问其他创建者的空间需要 grants；针对具体空间的显式 grants 优先，也可收窄拥有者权限。返回 undefined 关闭能力。只给出空间 ID 不构成授权。创建权限和授予范围在打开会话时固定；需要更新授权时重新装配会话。

## 多空间通知与生命周期

对象、空间序号、变化和提交回执经 StoreStorage 原子提交，默认由 SQLite 事务实现；可替换边界见 [存储适配规范](storage.md)。创建空间及其幂等回执也在同一事务内。提交后通过现有通知机制快速唤醒，跨连接读取持久序号补收。创建或写入成功但响应丢失、进程随即中断时，下一轮开始前的自动收拾经 Kernel reconcile 根据原调用身份核对，不重跑脚本。

watch 为每个 Agent 在每个 store 中独立保存关注项及确认位置。相同声明保留位置，改变集合从当前提交序号开始，空集合取消。先 watch 再 get/keys 读取基线，避免注册前后的观察空隙。订阅跨任务保持到显式修改。

下一请求的 `partitions.runtime.stores` 包含：

- `active`：当前任务使用或获配的稳定引用，含 taskId、items、total、omitted；每条为 id/name/description/descriptionTruncated。
- `items/nextAfter`：最多四个获配空间的普通目录及权限；更多内容通过 store.list 分页读取。
- `changes`：实际交付的空间变化页，每项含 store、订阅 revision、after/through/head、events、gap、hasMore。

所有空间共用每帧至多八个事件或缺口的预算，每空间每帧至多一个合并对象事件，确认后轮换下一空间起点。每份事件只包含位置、版本、删除标记和写入者，不自动加入对象正文。分区纳入 ProviderRequestCompiler 的真实计量。

完整模型响应被接受后，只确认实际帧覆盖的各空间序号；失败前未确认的通知可再次投递。通知确认表示已交付，业务完成需要另外保存状态。活动运行等待后台脚本或子任务时，任一已关注空间的相关变化可以唤醒下一轮；已结束运行仍由宿主再次 submit。

每对象最多 256 KiB，每个订阅最多 64 个选择项，每空间保留最近 4096 个变化，跨连接等待每 250 ms 检查序号。每个创建者在一个边界内最多 128 个活动空间，归档释放活动额度；每会话最多显式获配 128 个空间。事件缺口通过 gap 报告，正文和墓碑继续保留；JSON 引用仍须通过原材料能力授权读取。

空间生命周期由宿主管理：`storage.stores.archive(scope,id)` 撤回目录和模型访问，原始对象与回执保留。对象删除使用模型 remove，空间归档属于宿主管理。多对象与外部业务操作分别产生回执，不承诺跨操作原子性。

## 存储初始化

新会话的 store 目录由当前宿主边界内的已有空间和显式 grants 决定。没有创建或获配空间时目录为空；模型通过 store.create 获取持久 UUID，再用该 ID 访问对象。会话重启后按相同宿主边界和会话身份恢复目录，订阅由会话身份、store ID 和读写范围共同确定。

LocalContextStorage 使用 store_catalog、store_creations 管理目录与创建回执，store_heads、store_objects、store_changes、store_consumers、store_commits 管理空间数据。目录的 scope 是宿主边界，数据表的 store 是具体空间标识；写入与新订阅要求空间已创建且处于活动状态。

持久化端口与替换约束见 [存储规范](storage.md)。

## 当前任务的稳定 store 引用

创建、读取、列出键、写入、删除对象、订阅或向子任务共享空间时，Runtime 自动把 store ID 合并到当前任务的 storeRefs；普通 list 发现目录不激活所有空间。宿主显式 grants 和子任务收到的共享授权也自动参与活跃集合。继续任务和 Runtime 重启保持引用；新逻辑任务重建使用集合，当前获配授权继续可见，持久 store 本身继续存在。

引用通过现有 ContextStorage CAS 与任务检查点保存，包含 ID 而不复制对象正文。每次投影重新获取当前目录并核验边界和授权，再生成 `partitions.runtime.stores.active`。已归档或失去授权的空间不显示；引用不续租 execute 结果，也不代替 observe 读取真实数据。

引用列表最多使用当前投影预算的四分之一，且不超过 8000 字符；用途说明最多显示 160 字符，截断时 descriptionTruncated 为 true。放不下的引用计入 omitted，总数通过 total 明确呈现。模型用 `store.list({active:true,limit:20,after})` 分页找回完整活跃目录和说明。全部内容仍由 ProviderRequestCompiler 计量。

```json
{
  "active": {
    "taskId": "<当前逻辑任务 ID>",
    "items": [{"id":"<store UUID>","name":"登录调查","description":"持续收集登录状态证据","descriptionTruncated":false}],
    "total": 1,
    "omitted": 0
  }
}
```

## 持久协作

store 同时提供结构化对象、逐条事件和共享材料。对象关注与消息订阅分开，投递确认与处理确认分开。子任务通过持久请求与父任务交互，环境更新只在收束后的续跑边界生效。当前模型合同见 [Act 目录](../../packages/velaros/act/README.md)，子任务生命周期见 [Agents 模块](../../packages/velaros/act/agents/README.md)。
