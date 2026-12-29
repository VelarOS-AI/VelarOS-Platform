# @velaros-ai/agent

Act 执行核心：一个会话的持久运行控制（`createActRunService`）、单一模型循环，以及有界的子任务调度（`createAgentSupervisor`）。正式宿主经 `@velaros-ai/velaros` 的 `createRuntime` 使用它，那里已装好 ScriptAct 协议、上下文帧策略、执行入口与预算；自己装配的宿主按下面的端口接入，界面只要数据时用 `./contracts`。

## 用法

```ts
import {
  createActRunService,
  type ActContextPort,
  type ActExecutionPort,
  type ActInteraction,
  type ActProtocolPort,
} from '@velaros-ai/agent'
import { createContextRuntime, createContextView, type ContextStorage } from '@velaros-ai/context'
import type { ModelDriver } from '@velaros-ai/kernel'

// 宿主提供：存储、模型驱动（@velaros-ai/model 造）、ScriptAct 协议、上下文帧策略、统一执行入口
declare const storage: ContextStorage
declare const model: ModelDriver
declare const protocol: ActProtocolPort
declare const frames: ActContextPort
declare const execution: ActExecutionPort
declare function askUser(request: ActInteraction): Promise<unknown>

const sessionId = 'session-1'
const context = createContextRuntime({ sessionId, storage })
const view = createContextView({ sessionId, storage, context, sources: [] })
const session = createActRunService({
  sessionId,
  storage,
  context,
  view,
  model,
  protocol,
  frames,
  execution,
  instructions: '你是这个项目里的执行助手。',
  limits: {
    turns: 200,
    outputTokens: 4_096,
    safetyTokens: 1_024,
    projectionChars: 400_000,
    recoveryChars: 6_000,
    timeoutMs: 3_600_000,
  },
})

for await (const event of session.submit({ text: '修好 README 里的错别字', task: 'new' })) {
  if (event.type === 'text') console.log(event.text)
  else if (event.type === 'interaction')
    await session.answer({
      id: event.request.id,
      runId: event.runId,
      value: await askUser(event.request),
    })
  else if (event.type === 'state' && event.status === 'context_blocked')
    console.warn('上下文容量不够，这一轮停在这里')
}
await session.close()
```

## 入口

| 入口                          | 运行环境 | 内容                                                                                                                |
| ----------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------- |
| `@velaros-ai/agent`           | Node     | 运行服务 `createActRunService`、子任务调度 `createAgentSupervisor`、宿主要实现的端口，以及 `./contracts` 的全部数据 |
| `@velaros-ai/agent/contracts` | 任何进程 | 输入、事件、运行快照、交互、预算与子任务句柄等可移植数据                                                            |

## 约定

传输重试事件携带 `retry.at`（Unix 毫秒）与 `retry.rateLimited`，界面按截止时间计算剩余秒数。普通故障最多五次，HTTP 429 和 TPM 限流最多三次。服务端给出零等待也保留本地退避。

- 子任务可用 `collaboration: { root: 'D:/Projects/app', plannedWrites: ['src/ui'] }` 声明计划写入的文件或目录前缀：最多 32 项，每项及 root 最多 1024 字符，不支持 glob、绝对子路径或 `..`。根做词法规范化，Windows 盘符与 UNC 路径按大小写不敏感比较；不解析符号链接或文件系统别名。
- `start` 和 `resume` 在同一调度器内串行校验写入声明。同一父任务的活动子任务已声明相同或上下级路径时，调用以 `CONFLICT` 拒绝并给出对方任务 ID 和路径。等待交付或重新划分后再派发。续跑省略声明时沿用，提供时整体替换，空数组清除声明。未声明不代表只读，声明不锁定文件、不改变权限，也不覆盖主线或外部进程的写入。

- 主会话可选 `progressUpdates`。运行中的新增指示随下一次组帧提醒回应。连续八个静默操作回合才在下一请求提醒进度。仅计算接纳结果，提示不单独调用模型。
- 当前投影仍包含的图片可随已接受请求前缀复用；按数据、类型、来源、标签和重复次数核对，只追加新附件，不延长展示租约。图片移除、历史改写或容量重建会撤掉相应视觉前缀；另保留纯文本基线供回退。会话关闭时释放内存基线。使用本地 SQLite 的宿主重开时，从会话私有检查点恢复最后已接纳的完整无图请求，并重新核对协议、授权与逻辑历史。

- 已接受请求的稳定区前缀由打开的会话持有，连续用户提交之间沿用；默认不保留 `dynamic` 与末尾协议。所有供应商的普通工作轮均由 Runtime 启用追加复用。在上次已接纳的完整请求之后追加工具往返和状态变化，原生工具协议沿用，文本协议在末尾签发新帧标记。环境和时钟按字段更新，动态能力清单变化整项取代，null 清除；执行权限仍按宿主即时核对。仅在同一租约与观察授权内复用持续观察，未变化的正文可引用相同快照。租约失效、授权重置、段或协议变化、历史改写和预算回收时重建。局部历史、动态原生往返、修复和临时控制提示不纳入可复用尾部。未提供 appendState 的宿主保持原稳定区策略。每次仍核对逻辑历史、授权正文与容量，历史变化、历史帧超过独立预算或窗口不足时重建。`frames.policy.retainedFrameRatio` 控制历史帧占输入工作窗口的上限比例，默认 `1`，缓存优先：完整请求放得下就继续沿用，容量受阻才本地试算重建；可显式降低比例，`0` 每轮重建。该预算只限制重复状态帧，不删除原始调用与结果，也不重放程序；重建会放弃当次稳定前缀的连续复用。容量回收按重新积累前缀的保守增长估算收益；不足 `minTurns` 轮空间，或距上次回收不足 `minTurns` 个成功接受的请求就再次受阻，优先调用压力整理，必要时先封段形成可整理卷。回收记录与冷却跨用户提交保留，会话关闭后释放；整理后重新编译核对，不将发布成功视为容量改善。同段、同工作集无效不重试，冷却内不重复付费；整理不可用或失败时仍可发送安全的机械候选。历史帧按同一模型驱动校准后的边际输入估算，重建后重新核对正文覆盖；计量写入 `model-request.retention` 审计，供应商账单仍取真实 usage。进程重启与重新打开会话从持久历史重建。

- 一个会话同一时刻只有一个运行：运行中再 `submit` 抛 `CLOSED`；运行中的补充用 `steer`，它保留在途模型响应并在下一轮递交补充，并唤醒执行的前台与后台等待；执行端口的 waitSignal 只控制返回等待，原程序沿运行级 signal 继续，补充内容持久化后在轮边界递交，没有活动运行时抛 `UNAVAILABLE`。
- 提前退出 `submit` 的迭代就是取消这次运行；终态的 `state` 事件要等执行、租约与帧的收尾全部完成才发出。
- 子任务 `send` 在启动期间等待同一运行接纳；可选的调用者取消信号只结束这次等待，父运行取消同时取消子任务。进入收束后的输入会报告当前状态并指向显式 `resume`，续跑沿用原会话与累计预算。
- 执行端口要问用户时调 `request(kind, message, signal)`，它发出 `interaction` 事件并等 `answer`；回答只认当前运行的那一次交互，重复或过期抛 `CONFLICT`，运行结束时没回答的一律拒绝。
- 效果不明的操作不挡运行：它照实留在结算事实里给模型看，运行照常推进、照常收尾，不等宿主核对。
- `completion` 事件记录任务完成结果和未通过的前置条件：`completed`、`reason` 与可选 `recovery`。原事件持久化并可重放，不保存独立领域报告。
- `contextStatus.cache` 只投影上一次请求实际报告的缓存分项；readTokens、writeTokens 缺项表示未知。请求没有缓存用量时清除旧摘要，明确报告的零仍为零；账单继续使用独立的 usage 事件与审计。
- 完成失败后的恢复提示列出状态、原因、恢复动作与 `reportAvailable`；完整报告由领域事件与任务归档保留，当前视图按实际预算提供有来源的报告目录。
- 子任务暂停或失败时，句柄的 `error` 直接保留当前停止原因，完整事件仍从 `result` 读取；后续已接受回合或成功核查会清除已恢复的诊断。恢复同一子任务继续累计原有用量，预算耗尽后需要可用的宿主预算。
- `task: 'new'` 开新的逻辑任务与总预算（旧任务归档保留），缺省 `continue` 沿用原任务。
- `inputId` 只是宿主的消息身份，原样回到 `input`、`input-applied`、`input-retained` 回执里，不做重复提交去重；`input-applied` 只说明输入进了某次已归档的模型请求，不证明供应商已经收到。
- 输入或已接受的响应落不了盘时，不派发模型也不执行脚本：`submit` 的迭代抛出原错误，运行记为可恢复的 `failed`。
- 运行事件与状态都在 `ContextStorage` 里：`events(after)` 按持久序号重放，重启后 `inspect()` 给出恢复的状态；运行服务自己只持有本进程的取消权与待回答的交互。活动状态与交互事件返回独立的请求身份，`detail` 仍作为宿主不透明值保留。
- 模型报告的缓存读写用量同时保存在 `usage` 事件和 `model-response` 审计中；缺省表示供应商没有报告，不能当作零命中。
- 模型请求审计只保存编译器 v3 有界元数据、运行与请求身份、阶段计时、历史帧 token 计量，以及实际已发布帧的引用；完整 canonical/provider 请求、历史消息和图片不写入该记录，也不另建图片审计副本。真实请求只在 live 编译、发送和当前会话的前缀内存中使用；原始用户、助手和执行结果仍由各自原文记录保存。取消或请求审计归档失败时不派发。
- `createAgentSupervisor` 在启动子任务前就核对额度：累计超过 `maxChildren` 抛 `LIMIT`（跨重启与继续不重置，显式新任务才重新计数），并发已满抛 `CONFLICT`；父运行结束或取消时由宿主调 `cancelParent` 收束它已受理的子任务。取消端口失败仍等待真实子运行结束，取消与收尾原错共同报告；父取消不禁止后续显式派发。
- 子任务的 `job.result` 指向父会话里的一条结果摘要：只内嵌最新状态、最后一段非空回答及有界的验收/错误事件，并报告略去条数（`omittedEvents`）；完整过程仍从 `eventSource` 指向的子会话读取。start/resume/status 返回的句柄及宿主回调收到的 job/结果引用与调度器内部身份独立；摘要中的完成状态不替代父任务验收。
- 完整且通过协议校验的模型延续状态单独归档，由已接受响应引用；截断、协议拒绝或保存失败不会派发脚本，也不会把不透明状态交给宿主展示。
- 协议修复重发沿用当前实测校准，对追加诊断后的完整请求重新核对预算；供应商拒绝超窗时清空校准并重组。未通过协议的响应不会执行，修复估算也服从运行取消和截止时间。
- 活动运行的 `validateContext` 以相同实测校准、工作窗口和输出预留验收候选请求，不调用模型或推进回合；无活动运行时抛 `UNAVAILABLE`，估算服从调用方与运行自身的取消。无图片的推理延续请求也提供保守校准样本，其不透明状态容量仍单独预留。
- 预测性退卡、封段只在完整请求准入估算达到工作窗口 90% 且无可延续前缀时考虑；实际超窗、供应商拒绝、显式整理与续期不受此限。准入含安全余量，不等同于界面上的上次实测百分比。
- 同任务新提交在首帧前从最近主请求审计的 `textBytes` 和匹配的已接纳用量恢复一个样本，只认同一未截断型号；缺字段、换模、未接纳或缺用量则冷启动。原始字节估算含图时用全量输入作为文本上界，不猜减图片用量；图片和密文仍分别预留。精确计量和驱动已校准结果不参与此次恢复。
- 容量校准分别估计固定开销和正文增长，并用安全余量覆盖滚动窗口内全部实测样本；样本不足或趋势不可用时采用保守比例，校准不超过原始文本估算，也不影响精确计数、图片或不透明状态预留。
- 相邻封段过近时暂缓预测性的提前封段；实际请求超出工作窗口时仍尝试封存可回收的历史，每次组帧最多成功封段一次。本地重组后请求仍超窗才分配额外压力整理，仍无法容纳时报告容量受阻。预测余量留在宿主诊断；自动封段时模型接收阶段与实际工作集过载、停滞，显式整理在请求边界消费。
- 增量帧在逻辑历史延续且完整请求可发送时保留上次实际接受请求的稳定区；预测增长保留为宿主容量诊断。完整请求超窗时先重建当前帧，再尝试退卡与封段；无可延续前缀时继续按剩余轮数规划。稳定区、当前 dynamic、原生往返与协议统一计入完整请求容量。
- 当前观察及显式选择的局部历史由 `dynamic` 交付，位于稳定区之后、本轮协议之前；未授权观察不得进入增量。完整原生往返保留真实调用、结果与供应商延续状态，不拆组、不截不透明数据、不伪造回执。原生观察往返不写入普通逻辑历史，原始审计仍保留；业务结果继续进入普通增量。只有实际请求的完整响应被接纳后才确认该次动态交付。
- 专项原生工具执行成功后，宿主可通过 `frames.deliveryReady` 请求进入普通完成核查，省去最终产物已受理后的模型确认轮。该决定独立记入 `execution-completion` 审计；执行失败、待处理工作、用户补充以及必需材料缺失或过期仍阻止完成。

- 工作帧超窗时先验证 `recoveryChars` 投影，再至多四次本地试算可容纳的较大正文，保留增长余量并重建选中的投影。试算不请求模型或确认送达，字符密度只从最终完整帧学习；追加状态说明后继续核对工作窗口与模型容量。不可缩减的必需材料仍超窗时报告容量受阻。

### 组帧准备、候选与发布

一次组帧周期先准备稳定材料（能力 inventory、环境、当前段底座及已释放历史退役）；容量候选只试算正文、dynamic 和实际历史覆盖，不发布 `context:frame`、`context:request-proof` 或程序 `pendingFrame`。只有最终完整请求通过容量检查与证据验证，才发布选中帧及其正文证明，并登记程序帧；准备、估算和发布不代表模型已经收到材料。正式发布前重新核对授权、最新输入、段版本与 npm 环境；变化时丢弃周期并重新准备，不跨轮缓存。inventory 每周期一次，最终 npm 快照获取仅作版本复核并释放，须在计数中与 inventory 采集区分。

本地候选仍执行实际正文/历史载体 proof 核对，不把引用视为已读；失败、取消和预算试算不消费租约。租约仍在成功接受响应后由原 acknowledge/consume 路径扣减。宿主通过 `ActContextPort.beginFrame` 提供组帧周期；直接程序投影默认仍登记其帧。
- 显式 `task: 'new'` 只恢复新任务起点之后接纳的待消费输入；旧任务输入仍保留审计，继续原任务时仍可恢复其未消费输入。
