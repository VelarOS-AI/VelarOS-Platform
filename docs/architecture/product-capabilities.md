# 产品能力、发现与协作

能力单元各自声明模型操作和宿主端口。宿主选择装配的能力实例，Runtime 将有效权限和当前会话投影给模型。实际声明和示例从 [Act 目录](../../packages/velaros/act/README.md) 与生成合同读取。

## Features

Features 向模型提供产品能力发现和按需加载。`list` 读取宿主能力快照。`search({ query, limit })` 通过可选的 `discover(signal)` 检索当前会话的全局、项目与人员技能摘要，未提供该端口时从已安装列表检索。查询最多 512 字符，默认返回 5 项，上限 20 项。相关性相同时优先默认引用。`load({ id })` 由宿主重新核对当前范围并读取正文。安装和卸载由宿主授权并负责真正发布，取消在副作用边界生效。[Features 不变量](../../packages/velaros/features/spec/invariants.md)

分发来源和安装成本由宿主决定。扩展目录时应验证取消后的迟到结果、初始上下文和显式加载使用同一身份。

分类通过 `FeatureCategory` 和 `FeatureCategories` 统一。v1 定义、v2 作者清单、目录摘要和模型声明携带同名的可选 `category`，其值为 skill、tool 或 extension。宿主用主分类组织目录。页面、模块和权限仍按各自的贡献合同处理，主分类不参与执行授权。官方目录发布时应显式填写该字段。

### v2 作者清单与注册

`featureManifestSdk.parse` 接收已解码的 `feature.json`，返回可移植的 `FeatureManifestV2`。`id` 沿用小写 npm 风格，可带 scope。`schemaVersion: 2` 选择作者格式，`version` 是包的完整语义版本，`hostApi` 是宿主 API 的 npm semver 范围。`runtime.modules` 沿用 `{ module, entry, contract }`，纯工具包可以省略 `instructions`。`packages`、`hostCapabilities`、`sdkCapabilities` 和 `permissions` 分别声明包、模型能力、宿主 SDK 能力与权限请求。v1 `FeatureDefinition`、`FeatureSummary` 和 `features.load` 继续描述本轮宿主投影。

v1 投影与 v2 作者清单共享 `LocalizedFeatureText`。国内与海外使用同一插件身份和调用接口。顶层 `name` 和 `description` 保留原文，使用者通过 `resolveFeatureText` 按请求语言选取整对文案。新增语种通过可选的 `translations` 记录表达，`defaultLocale` 可标注原文的 BCP 47 标签。现有单语清单维持安装合同。官方发布或内置装配依据宿主核实的分发来源调用 `assertBilingualFeature`，要求中文、英文各有完整名称和说明。任何作者都可以提供多语文案；显示名称、品牌、语言与包 ID 前缀均不构成来源凭据或授权。

`resolveFeatureText(feature, locale)` 返回独立的一对文案。它用 `Intl.getCanonicalLocales` 归一语言标签后精确匹配。没有精确匹配时，优先使用同主语言的原文，再查同主语言的译文。通用语言标签优先，其余依规范化标签的字典序选取。请求标签无效或没有匹配时回退到原文。未标注语种的原文可用于回退，双语覆盖仅计算显式标签。

宿主的 v1 与远端数据边界可将 `...featureLocalizationFields` 展开到自身的 Zod schema，再对含本地化字段的记录调用 `validateFeatureText`。v2 解析器执行相同检查。相同规范标签的多个键及其与原文标签的碰撞报 `CONFLICT`，非法标签和缺失、空白文案报 `VALIDATION`。这些入口接收已解码对象；逐字相同的 JSON 成员名只能在解码保留各成员时查重。

| 贡献点（hostApi 1.x） | 字段、激活与退出 |
| --- | --- |
| `contributes.pages` | `{ id, label, slot, view, when? }`。`sidebar`、`settings` 可容纳多个页面。首次打开时宿主按代次隔离加载归档内 HTML，停用时移除入口、视图和句柄。 |
| `contributes.actions` | `{ id, label, slot, call, input?, result?, when? }`。`call` 指定 `{ module, operation, featureId? }`。用户触发时 `text-selection` 提供 `selection.text`，`chat` 提供 `chat.input`。每个输入字段声明 `{ from }`。`result` 可选 `inline` 或 `none`。宿主依据目标操作合同校验实际参数，并以原调用者的身份和权限执行。 |
| `contributes.services` | `{ id, entry, start: 'onEnable', exclusiveKey? }`。宿主在启用后取得该代次的启动和停止句柄，同一 `exclusiveKey` 只能由一项服务持有。切换前预检冲突，停用后释放。 |
| `featureDependencies` | `{ id, version, optional? }[]`，缺省为必需。兼容且启用的依赖参与环检测。缺少必需项或版本不符会阻止快照提交。可选项缺席或不兼容时，检查器返回应撤下的动作键。 |

文件预览器的扩展名、媒体类型匹配和默认提供者选择仍在设计阶段。本版解析器会将 `contributes.previews` 报为未知字段。

注册键由 `contributionKey(featureId, kind, localId)` 生成，例如 `@team/reports:page:overview`。`page`、`action` 和 `service` 各有局部命名空间。宿主可用完整键保存状态或编码成路由段，在同一位置以键稳定排序。`when` 接受 `project.bound` 或 `dependency.<已声明的 Feature ID>.enabled`。同包操作默认属于本包，`feature:<依赖 ID>` 可直接指向该依赖的同名模块，跨包使用别名模块时在 `call.featureId` 中明确提供者。

`validateSnapshot(manifests, { hostApiVersion, operations, reservedFeatureIds, reservedContributionKeys })` 接收拟启用的完整集合。后三个字段均可省略。`operations` 为宿主从候选代次实际操作合同核实的 `{ featureId, module, operation }[]`，省略时公开操作集为空。返回的 `unavailableActionKeys` 按稳定键排序。错误提供 `context.path`，并在已知时提供 `context.featureId`。字段及未公开调用返回 `VALIDATION`，版本或必需依赖不可用返回 `UNAVAILABLE`，重复键、独占和依赖环返回 `CONFLICT`。

清单对路径执行跨平台词法校验，拒绝绝对路径、URL、空段、点段、百分号编码、查询、片段及 Windows 设备名等含义不确定的写法。宿主持有来源、经核实的发布者、启停状态和授权，并在安装或访问资源时核验归档条目、真实文件边界和代次。只有预检成功后才由宿主提交候选快照、交接独占服务。

`features/contracts` 供主进程及浏览器构建共用。锁定 Runtime 的宿主可把同一提交的 `baselines/features/manifest-v2.mjs` 和 `manifest-v2.d.mts` 复制到同一目录，从 `.mjs` 导入 `featureManifestSdk`、本地化字段、文案函数及类型。运行时复用宿主安装的 `zod` 4、`semver` 7 和统一包的 `@velaros-ai/velaros/core/error`，以便消费者按同一 `AppError` 构造器识别错误。两个文件的首行标注合同源码 SHA256。`bun run generate:feature-contract` 重建快照，`bun run check:feature-contract --against <副本目录>` 在对应 Platform 提交上验证来源。清单验收覆盖选区统计、周报侧栏和可选定时服务等作者场景。[公开用法](../../packages/velaros/features/README.md) · [合同验收](../../packages/velaros/features/spec/manifest.test.ts)

## Skills

Skills 从安装目录登记包及其依赖，按会话激活，按程序租约固定依赖视图。同一注册处按模块名和完整声明文本复用冻结的静态合同，各会话的活动选择、授权和 Node 环境保持独立。减少重复包读取和环境写入时，需保住安装代次、取消及关闭后的失效语义。[Skill 运行](skill-runtime.md) · [Skills 不变量](../../packages/velaros/skills/spec/invariants.md)

Skill 校验、安装和租约获取时按宿主执行版本核对 engines.node。npm 安装与锁文件恢复严格核对依赖引擎，失败不切换已发布代次。

包安装和重载可能跨进程。性能改进要分别测共享目录中的冷读取、并发加载以及旧租约在版本变化后的行为。

## Sessions

list 仍为只读。ask 和 tell 改为 execute 模式的 write 操作，沿用 Kernel 的调用身份、权限、输入目标和持久回执。输入校验拒绝显式标记无效果，已接纳的 queued 只证明接收。中断时效果未知，不能按纯读自动重发。助手没有投递端口。

Sessions 通过宿主目录寻址已有会话。list 的 recentTasks 在宿主可见范围内提供最近三项任务的辅助模型摘要、开始时间、状态和过期标志。相关时用 brief({ to }) 读取最新有效的目标、已完成、剩余、阻塞与产物。没有可共享的有效简报时返回 null。输入框的下一步建议只在原会话读取。ask 逐次向来源用户展示目标和任务全文，明确授权后由宿主复核身份、排队并等待结果。tell 免授权，只同步信息，queued 表示活动运行已接纳消息。空闲会话的笔记、目标和只读追踪则通过带身份核对的控制 lease 处理。[Sessions 不变量](../../packages/velaros/sessions/spec/invariants.md) · [存储控制 lease](../decisions/0029-session-control-lease.md)

跨产品目标发现和排队均依赖宿主。新增接入应验证自身与其他会话的边界、空闲目标和取消后的迟到响应。

## Images

Images 把图片内容和编辑请求通过显式宿主端口交付，文件定位、授权、真实产物的发布各有自己的证据。本机 `imageOverview.render` 按上传顺序生成一张带序号的 JPEG 总览，只使用预览，解码前核对格式和尺寸；归档原图保持独立。模型输入的预算预览仍须能定位原图；`images.view` 只返回展示元数据，`images.read` 经同一上传授权端口把原图交给脚本解码，不自动发给模型。[Images 不变量](../../packages/velaros/images/spec/invariants.md)

macOS 本机端口用 `sips` 先裁后缩。双零偏移在命令行会居中，原点裁切经解码后由 `sips` 的画布从左上角取像素。裁切时核对生成图片的尺寸后才进入交付，回执尺寸读自实际输出。命令失败时回执标明失败阶段，批内其他成功的图片照常交付。

本机裁缩前与 `view` 原样交付前，PNG 的默认图像需通过数据块校验、压缩流解码和像素行核对。原件核验失败返回 `VALIDATION`；本机生成的 PNG 核验失败返回 `PLATFORM`。核验流式消耗解压数据，上限为 256 MiB，正常黑色或透明像素可交付。

不同后端的格式和大小限制需要在入口公开。优化应以图片顺序、取消后结果和实际产物路径的验收为准。

## Office

基础 Office 合同和模板只提供八项独立操作。可选转换器由单独的 `velaros:markitdown` 提供，宿主在装配时按可用性注册，实际转换前重新定位。没有安装时仍可用 readPdf 和 preview。验收见 Office INV-15 和 Desktop 工作区目录测试。

创建 Excel 时，单表和多表输入的非空 columns 都会写入首行表头，rows 只传数据。省略 columns 时按 rows 原样写入。两种入口的模型说明由同一份操作类型生成，验收检查定向查询返回的参数指南。

默认写入遇到同名目标时，创建检查和并发发布都返回 `OFFICE_OUTPUT_EXISTS` 并保留原文件。宿主可通过 `OfficeSpacePort.getProtectedPaths` 声明只读文件或目录。准备与发布时按路径和真实目标复核，命中保护返回 `OFFICE_OUTPUT_PROTECTED`，覆盖、追加和新建均受约束。保护路径的读取仍受原有工作区范围控制。错误回执提示按用户允许的方式另存或报告冲突。

验收按本次写入回执的产物路径进行只读预览。解析失败说明原因与未完成的核验，并保留已经写入的产物事实和已有原件。

Office 在空间根内读写、预览和转换文档。转换器通过宿主的原生参数接口调用，读写结果按已知事实记录效果。预览明确实际范围和截断，HTML 由受限规则净化。PDF 提取与渲染共用本地字符映射。文字层稀少或异常时提示核对，显式选页可让宿主按图片预算交付原页，不在文字回执里放入图像数据。[Office 不变量](../../packages/velaros/office/spec/invariants.md)

转换器和编解码支持随宿主而变。结构可解析和实际版式是两项验证，大文件优化要分别验证取消、截断说明、部分产物及输出安全。

## Computer

Computer 把输入、窗口、语义控件、截图和有界录像统一委托给用户实际桌面的 helper。坐标绑定图像和窗口空间（`screen` 只是 `primary-display` 的安全别名，全局坐标必须显式声明，不隐式回落），窗口截图返回所属进程 `processId`，慢速 UEFI/虚拟机输入可在操作层按有界间隔经现有按键端口逐字符发送并响应取消，按住操作有释放租约。Linux X11 的语义操作使用独立的 AT-SPI 总线；仅接受进程、标题和几何唯一匹配的窗口，发送前复核控件归属。不支持的动作不回退到物理输入。helper 代次隔离旧请求，sidecar 响应按帧装配；取消信号在动作派发与结果发布的边界传递。[Computer 不变量](../../packages/velaros/computer/spec/invariants.md)

能力依平台和实际后端报告。系统强杀后输入释放、受遮挡窗口捕获及 Linux 会话类型都有局限。原生功能按 Windows、macOS 或实际 X11 环境分别验证。

## Browser

ElectronBrowserRuntime 管理页面和释放状态，BrowserSessionActionQueue 在读写动作入口统一核对宿主是否已释放与会话代次。清理路径仍允许在释放期间使用。

Browser 通过宿主的已有站点资源操作页面。动作按会话串行，超期未收束时隔离资源；模型诊断和 CDP 会话与宿主各自持有生命周期，离站时清除模型的设置。截图按实际页面、区域与交图通道交付。[Browser 不变量](../../packages/velaros/browser/spec/invariants.md) · [Browser 与 Bridge](browser-scriptact-bridge.md)

DOM 行为、完整页面截图和 CDP 隔离依赖真实 Electron。实现测试与真机验收分别记录，新增页面操作优先验证资源归属、截图坐标和取消。

## Web

工具摘要直接展示 search 与 read 的参数名，read 返回正文的位置是 text。仅 read 允许用 chars 表示 maxChars，二者同时出现时拒绝。生成声明、参数检查和分页使用同一长度上限。见 Web INV-8、INV-12。

Web 负责 HTTP 取证与搜索，按实际响应预算读取并保留来源。最近补了搜索服务响应上限和取消后的发布边界，避免不受控读取进入模型投影。[Web 不变量](../../packages/velaros/web/spec/invariants.md)

供应商结果质量和页面可读性相互独立。优化时应验证大响应、取消、内容缺失和出处的可追溯性。

## Act System

长期记忆使用宿主授予的 user、person 或 project。按归属读取只触达指定端口。混合检索排除要求明确指定的提供方，按正文匹配度合并，最多八条。多库新增必须指定归属。更新与删除使用原条目 ID。Desktop 可授权本地个人、成员和单一项目，Workbench 仅授权工作区项目。自动整理和首次投影共用[记忆版本合同](core-and-storage.md#memory)，仅显式召回的提供方不参与。Desktop 和 Workbench 管理列表读取当前有效版本，删除本地记忆必须核对页面看到的版本。

Store 自动帧只交付活跃引用、共享授权和事件进度。目录与正文通过 list 和 events 按需读取。消息实际交付后推进游标，业务处理确认独立。支持目录发现时，Store、Environment、Programs 和 Executions 的管理操作从固定工具说明移出，实时资源只在动态尾部补回相关操作。稳定前缀不随任务事件改变。

同一模块描述上的检索与帧尾参数投影按操作名和展示形式分别缓存。每次按届时授权决定候选，简短投影不可替代完整调用合同。

精确搜索可跨包匹配，按授权分页后加载有预算的参数指南。自然语言查询在精确和字面匹配之后，按完整词对操作名、操作摘要和包说明排序，包说明补充领域线索，中文相邻字对补充分词差异。多个授权包都命中的词权重较低，同一包的操作数量不抬高词频。对已授权系统成员使用错误包名时，描述错误会给出正确的查询入口。声明索引与指南只按不可变描述对象复用。整包和单独导出都需显式请求模板，操作元数据只保留副作用与允许的调用模式。

Act System 按当前权限暴露模块发现、笔记和共享 store。模块目录按包分页，搜索按实际操作返回精简参数提示，详细声明通过指定导出读取。运行期引用、正文版本、当前投影和持久所有权分别维护，模型按需读取合同而无需把所有模板放进基础上下文。[自管理空间](act-system-space.md) · [Act System 不变量](../../packages/velaros/act/system/spec/invariants.md)

扩大共享或通知能力前，验收应覆盖范围撤销、版本冲突、跨会话通知和重启后重读。

## Act Search

Act Search 在有界预算内启动检索分支，回传可定位的证据。续查沿已有父身份和权限，搜索成本计入真实运行账本。[检索链路](advanced-search.md) · [Act Search 不变量](../../packages/velaros/act/search/spec/invariants.md)

缺失证据应显式反馈。后续优化用同一冻结数据比较证据覆盖、重复召回与续查成本。
