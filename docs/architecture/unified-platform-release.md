# Platform 基础与能力发行

平台代 `1.0` 使用两个安装身份：`@velaros-ai/velaros` 提供基础 Runtime，`@velaros-ai/capabilities` 显式提供专项能力。两包同版发行；能力包通过普通必需依赖固定到同一 tag 的官方基础归档，不通过 registry-only peer 找基础，也不内嵌 Kernel、Agent、Context。源码包拓扑与安装边界分别管理，发行单元单源为 `scripts/release/platform-distributions.mjs`。

## 接入合同

基础保留根、contracts、renderer、node、execution、memory、act/system、act/search、act/agents 及原 core/kernel/model/agent/context/script 的公开子路径。专项单元 features/images/sandbox/project/computer/office/browser/web/sessions/skills/act/bridge 只进入能力包；没有旧专项入口别名。确切签名、删除项、宿主与资源所有权见 [ADR 0028](../decisions/0028-runtime-foundation-and-capability-distributions.md)。

每个归档只复制登记的单元、资源与必要声明。AST 核对 JS、声明和跨单元模块引用；扩展只能经基础公开入口访问，基础引用扩展会拒绝发行。第三方依赖按实际引用及真实运行发现清单计算，核对安装版本和源码范围后固定版本。专项 vendor、二进制和 resources 不进入基础，也不靠 optionalDependencies 隐藏体积。

同时装配基础与能力的正式产品在普通 dependencies 中固定两份 canonical Release URL，能力包内部对基础使用同一个 URL。正式发版不写 overrides/resolutions；开发覆盖不能成为生产安装或共享实例的前提。Bun 把 file 与 HTTPS 视为不同来源，即使归档字节相同也可能另装基础；成对生产依赖不混用这两种身份。本地缓存可用于校验或恢复下载，不代替 canonical 依赖声明。仅使用基础的产品不涉及该共享解析边界。升级同步两份依赖来源与锁文件 integrity，并核对实际唯一基础实例。完整接入规则见 ADR 0028。

## 所有权与验证

公开合同仍归模块 provides/requires、源码 exports 与 governed-modules。发行器派生各安装身份的入口并剔除开发 overrides/resolutions；基础和扩展继续使用 safe-package-pack 的独占临时目录、超时、进程组回收和路径边界检查。正式发布的整列 tag 同时产出两种固定身份；消费者独立选择安装清单。

为验证指向本 tag 的真实依赖，发布器先完整上传待验归档，再将候选设为 prerelease 且 non-latest，使 canonical URL 可下载；实际两份归档必须通过无覆盖普通安装、冻结安装、源码摘要与锁来源、唯一基础实例、严格声明和真实项目事务验证，收据上传并再次核对后才晋升 stable/latest。失败尝试恢复 draft，不宣称正式成功；原归档不换成本地改写元数据。

发行接入由源码构建、静态门及实际归档消费者验证。`bun run check:unified-platform` 对基础和扩展各打包一次；先只安装基础，独立执行 JS 与 skipLibCheck:false 声明消费，再安装显式项目扩展，在同一 Runtime 上执行真实文件事务。基础消费者经过输入、确定性 ModelDriver、真实命令和文件、交互、取消及跨 Runtime 恢复；确定性驱动不证明供应商 API 可达性。receipt.json 记录宿主平台、真实来源、压缩和安装体积；Windows 结果不能代替干净 Linux。

临时验收归档只交接固定路径和 SHA256，不自动更新产品仓依赖或远端发布。Linux 验收由只读 CI/隔离环境运行同一最小消费者，供应商 API 验证需明确测试凭据与隔离目标，不在用户生产服务上执行。

## 独立宿主包

`@velaros-ai/host-runtime` 在 `host-runtime/` 单独管理版本和锁文件，不进入 `v*` 基础发行。更新清单版本，运行 `bun run check:release-source`，再为验证通过的提交创建 `host-runtime@<版本>` 标签并使用 Release Packages 工作流。发布器复核标签、打包，隔离安装候选归档后公布稳定版并保留基础发行的 Latest 标记。消费仓按[升级说明](../engineering/platform-consumer-updates.md)固定归档和验证产品行为。

### 共享执行环境

只在受信任的宿主运行时调度模型。当前用户请求进入会话后，先用辅助模型对原始目标、近期工作摘要、可用技能和本机工具做一次结构化决策。可自包含的问答与澄清通过原会话完成。继续和委派保留原始输入与历史，主模型不接收辅助模型改写的任务。没有辅助模型、决策超时或输出无效时直接沿用主模型。附件、自动任务等需要完整上下文的请求不允许直接回答。与并行启动主模型相比，复杂任务增加一次决策延迟，简单问答可以免去主模型调用。

场景如跨文件检索、数据汇总，以前由固定词表提示任务模型主动申请工具，现在由辅助模型决定需要的工具或返回空计划。仅对已授权的命令选择安装方案。宿主执行本地探测、审批、下载和验证。向会话动态工作流提供可用路径，向程序与管道传递目录，不改全局 PATH。已拒绝的申请本轮不再发起。技能草稿仍需通过现有审批和目录保护。

执行回执中可识别的缺失命令与依赖只作为线索。辅助模型根据原始任务决定是否补充，不自动重放程序。统计只记录固定分类、阶段、结果、耗时和用量。准备成功和实际使用分开统计，任务完成仍看独立的任务结果。验收覆盖普通问答、两端冷启动与复用、无安装权限、异常恢复和取消。

### 前置调度的推理与取消

Desktop 和 ADE 各自创建一个 `ConversationModelPool`，统一绑定会话标识、并发额度、请求用途及独立的上下文容量。在前置判断、依赖复判及安装资源选择时用 `provider(model, {purpose: 'decision'})`。适配器按需复用低推理工厂，火山方舟在这类请求上关闭深度思考，拒绝该字段时独立退回。普通工作沿用原配置，技能沉淀、记忆整理和后台摘要使用 `purpose: 'auxiliary'` 固定低档。两种用途复用本轮已解析的提供方，各自惰性创建工厂，避免为同一模型重复查询模型目录。仅本地技能、历史和可执行文件探测可以并行，主任务等待判定结束。前置判断与依赖复判随当前轮次和会话取消，不设独立超时。模型报错或响应无效时记录 `task.fallback` 后继续主任务，取消只记录 `task.decisionMs`。审批和下载有独立生命周期。跨轮缓存判定可能复用失效的工具状态或上下文，因此只复用工厂，不缓存用户输入或判断结果。
