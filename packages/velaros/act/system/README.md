# @velaros-ai/velaros/act/system

模型的自管理系统包 `velaros:system`：`modules` 发现能力与定向合同，`programs` 发布和发现参数化程序，`executions` 读取当前任务作业的状态与有界输出、定向停止，`goal` 管目标，`memory` 管长期记忆，`materials` 查任务原文和回执（`list({kind:"image"})` 专查上传图片的文件名与附件 ID），`store` 管共享状态，`environment` 管持久 npm 依赖。`createRuntime` 按会话装配；宿主固定记忆、空间、程序与来源权限。

## 用法

```ts
import { createRuntime, type VelarosRuntimeOptions } from '@velaros-ai/velaros'
import type { ContextStorage } from '@velaros-ai/context'
import type { CodeRunnerApi } from '@velaros-ai/script'
import type { ModelDriver } from '@velaros-ai/model'
import { systemModules, type StoreConfiguration } from '@velaros-ai/velaros/act/system'
import { createMemoryStore } from '@velaros-ai/velaros/memory'

// 宿主给：存储、执行口与已核验的执行授权身份，模型、记忆根目录、当前用户及获准访问的共享空间
declare const storage: ContextStorage
declare const runner: CodeRunnerApi
declare const binding: VelarosRuntimeOptions['binding']
declare const model: ModelDriver
declare const stateDir: string
declare const userId: string
declare const teamStore: string

// 长期记忆一个作用域一个目录，作用域由产品定（这里按用户）
const memories = createMemoryStore({ root: `${stateDir}/memory` })

const runtime = await createRuntime({
  storage, runner, binding,
  model,
  prepareSession: async ({ parentSessionId }) => parentSessionId === null ? {
    memory: { primary: "user", scopes: { user: memories.scope(`user:${userId}`) } },
  } : {},
  // 主会话的持久空间：边界、能不能新建、授权过来的空间与键前缀
  stores: (): StoreConfiguration => ({
    scope: `user:${userId}`,
    create: true,
    grants: [{ store: teamStore, read: ['shared/'], write: [] }],
  }),
})

// 宿主界面只列业务能力：velaros:system 的成员不单独列
const business = runtime.modules().items.filter((card) => !systemModules.owns(card.binding.moduleId))
console.log(business.map((card) => card.binding.moduleId))

// 用户在界面上暂停目标：和模型的 goal.update 共用一份账本，按版本改
const session = await runtime.openSession('main')
const goal = await session.getGoal()
if (goal?.status === 'active') await session.controlGoal({ baseRevision: goal.revision, action: 'pause' })
```

## 入口

| 入口 | 运行环境 | 内容 |
| --- | --- | --- |
| `@velaros-ai/velaros/act/system` | Node | 系统成员的装配 `systemModules`（及单项的 `memoryModule`、`modulesModule`、`storeModule`）、它们要的宿主端口，目标、笔记、记忆、空间与模块目录的数据 |

## 约定

- 宿主一般不直接装：`createRuntime` 按会话挂好这些成员，业务模块不能占用它们的身份；单项装配只给自己拼 Kernel 的宿主用，状态都按调用会话从宿主端口现取。
- `modules.search({query,module})` 用可选的公开包名限定操作命中页。精确方法名可一次命中多个包，优先阅读 `hit.inputGuide` 核对组合约束。用 `hit.module` 和 `[hit.operation]` 读取具体声明。
- `modules.list` 的真实 `exports` 可直接作为查询名称；`contentRevision` 标识声明与模板正文。`describe({module,exports:['read','edit']})` 同次交回去重的类型闭包与模块共同规则；整包和指定导出都只在 `template:true` 时返回示例。operations 只含效果与允许模式，输入和回执统一从声明读取。查询与版本号不授予权限，也不代表模型已看到正文。
- `programs.publish` 检查并归档完整源码与附属模块，不执行；新名称的 `baseRevision` 为 0，更新同名程序带当前名称版本。目录交回不可变 `sourceRef`、源码 `contentRevision` 和发布时依赖身份；后续按正常 `execute({sourceRef,input,blobs})` 复用，每次仍核对当前权限、模式与真实回执。名称、用途和参数说明是作者数据；查询先按授权及任务重置边界过滤，旧版本不会替代当前名称，也不恢复已失效的来源权限。
- 模型写 `import { modules, goal, memory, materials, store } from 'velaros:system'`；同一会话每个成员只挂一种投影，按装配与授权取第一个可用的，实际操作与可用条件见 [Act 能力目录](../README.md)。
- `prepareSession` 的 `memory` 指定授权归属。多库新增明确指定目标，按归属检索不访问其他库。每份归属可接 Markdown 作用域，也可通过 `SessionMemoryPort` 接自定义提供方。子任务须独立绑定。
- 不给 `stores` 时主会话在 `session:<id>` 的边界里建自己的空间，返回 `undefined` 就不挂 store；每次启动或续跑普通子任务时，Runtime 通过 `StoreSession.inherit()` 读取父任务当前可用的空间和对应读写范围。父任务有创建权时，子任务也可在同一作用域创建空间，新空间归创建它的子任务所有。共享空间的继承不会授予递归派发能力，长期记忆仍需独立绑定。详见[共享空间](../../../../docs/architecture/act-system-space.md)与 [INV-15、INV-16](spec/store.test.mjs)。
- 目标只在主会话：宿主的 `getGoal`、`updateGoal`、`controlGoal` 与模型的 `goal` 共用一份按版本追加的账本，版本不对抛 `GOAL_CONFLICT`、不合法的状态变化抛 `GOAL_INPUT`；删除只留 `removed` 墓碑，暂停的目标不会因新消息恢复。有依据的 `done` 按完成核查合同收尾。
- 宿主随提交给出的目标正文完整保存，`goal.get` 返回全文，模型建立目标与更新依据仍受既有内容上限约束。工作帧的 `objectiveInRecord`、`reasonInRecord` 给出原文 `ref`、`pointer` 与 UTF-16 长度，可用 `materials.read` 分页读取；当前目标跨任务可读，历史版本沿用材料授权。
- 执行结果可按回合、按段或按任务驻留。用 `materials.release` 结束展示，仍可按原引用读取。
- Runtime 按上下文容量安排整理，宿主可用 `context: { maintenance: false }` 关闭。旧工作笔记留在材料归档。
- 整理首帧提供用户输入与近期原文，保留真实引用、范围和补读位置；模型按需要读取已有引用，查更早材料时再分页列目录。输入分页按已接受请求的真实送达范围推进，父任务的压缩目标不限制整理器读取原文。
- 整理目录与任务归档共用材料分类，按可见的输入、回复、源码、结果、笔记与历史卷计页；游标指向页末真实序号。授权重置后，仅当前材料和用户明确重新附上的旧材料可被发现。卷叙事校验一次列出全部越界引用，修正前整份补丁不发布。

- `materials.read` 可传展示中的执行结果字段 `pointer`，按该字段的 UTF-16 字符分页；字符串直接返回正文，其他值返回 JSON。响应携带相同 `pointer`，`record` 仍标识完整归档。路径、页长和引用权限均受校验；省略路径时保持整份归档读取，旧宿主收到字段读取会明确报告不支持。

执行结果的必需块缺口带有 `runtime.decision.missing[].read` 整块入口。将它传给 `materials.read`，从 `offset: 0` 开始，每页原样 `output(page, {key: 唯一键, view: {mode: 'full'}})`，再按 `page.offset + page.text.length` 续页。`delivery.receipt` 是宿主绑定原文身份、版本及字符范围的回执；只有本次模型请求实际完整携带的页连续覆盖整块，才满足原块的 `required`。省略 pointer 时可分页交付整份结果归档；两种表示的范围分开核对。

可以在同一段 execute 中输出多页，展示预算仍按原合同分配。仅调用 read、只输出 page.text、把 page 嵌套到其他对象、改写页对象、召回局部字段、页再次截断或所需页已退出当前历史，都不产生完整交付证明。初始摘录不参与分页覆盖，释放仍需显式 release。

脚本失败后，`runtime.progress.feedback.recovery.index` 给出该结果的调用索引入口。先 `materials.read(index)`，按索引的 `id` 调用 `materials.read({ref: index.ref, invocation: id})`，即可在同一次 execute 中收集已落定的原始调用回执；大索引与回执均按 offset/limit 分页。`pointer` 此时相对回执根，含 `outcome`、`effect`、`value`、`error`，失败或未知状态保持原样。调用召回不会重新执行，不签发必需输出块的 delivery；未落定回执返回明确不可用。release 和封段不删除召回权，任务授权重置及跨会话限制沿用原文规则。


持久 npm 管理由宿主显式选择。宿主从 `@velaros-ai/velaros/node` 创建 Node 执行口，确认同一执行口的 npm 客户端可用后交给 `createEnvironmentRegistry({ directory, npm: node.npm })`，通过 Runtime 的 `packageEnvironment` 注入；省略时不挂载 `environment`，不接受布尔开关。`npmCli` 可指定随产品分发的 CLI。环境目录由产品选择，受约束宿主须把安装根和 npm 缓存纳入已授权写根。

模型从 `velaros:system` 导入 `environment`，用 `list/search/describe` 查询，再用 `apply({baseRevision,install,remove,allowScripts})` 一次变更依赖。同名包指定新版本即升级或降级；安装和删除可同时完成替换。支持 registry 版本范围、标签和 npm alias；锁文件与安装收据保留具体版本。生命周期脚本默认关闭，需要时可显式开启并沿用宿主权限。

安装成功后，当前已打开会话的下一次 Node 或 Shell 执行自动获取新快照，直接 import 和包命令都可用。工作区依赖按原生 Node 规则优先，Skill 的固定包名冲突时使用 alias。包目录提供实际版本、README、package.json 和命令名，模型需验证目标功能。`rollback` 将保留历史发布成新版本；正在运行的进程及其后代保留原快照。进程回收不完整时保留文件供宿主核对；正常结束后释放租约并回收超出保留历史的版本。

`executions.read({executionId,cursor,limit})` 只读当前任务已受理作业；游标按合并输出的 UTF-16 偏移，保留末尾 32768 字符，单次默认 8000、最多 16000。返回流、游标、截断与完成标记；stderr 文本不代表失败，未知清理状态继续报告 unknown。`wait({executionId,waitMs,cursor,limit})` 按原身份等待终态，省略 waitMs 等到终态，显式值为整数 1..60000；模型短等待按最少 15000 毫秒处理。到期返回当前快照，取消仅结束等待，终态或 unknown 立即返回，不能等待自身。`stop({executionId})` 提交停止请求后继续读取实际终态，不能停止调用者自身。输出变化不会提前结束等待，正常结束即时返回。

普通执行槽满时，用 exec 的空源码与 `options.control:{kind:"read",executionId:"回执身份"}` 或 `kind:"stop"`；文本传输在空 execute 段的选项里提供 `control`。宿主生成固定程序，独立控制通道最多同时执行一个，墙钟最多 5000 毫秒；自定义源码、模块、原文绑定及后台标志均不能夹带进入该通道。
