# model 域不变量登记

每一条都是本模块对外的承诺。改动或删除任何一条，都要在差量报告里点名并说明原来的承诺为什么不对；
新增一条同样要点名。

检验方式分五档，`check:module-ownership` 门会核对每一行的检验器是否真的存在：

| 检验方式 | 含义                                             | 检验器写法                    |
| -------- | ------------------------------------------------ | ----------------------------- |
| 测试     | `spec/acceptance.test.ts` 里有以该编号开头的用例 | `spec/acceptance.test.ts`     |
| 类型     | 由类型定义钉死，改不了                           | `src/<文件路径>.ts::<类型名>` |
| 门禁     | 由仓库门禁脚本机械核对                           | `check:<门名>`                |
| 运行时   | 实现里有断言，违反即抛 `INVARIANT`               | `src/impl/<文件>.ts`          |
| 文字     | 目前只有文字描述，没有机器检验                   | 留空                          |

文字档在模块卡片的健康栏里显示为「未验证」，不算通过。编号只增不重排。

| 编号   | 不变量                                                                                                                                                                                                           | 检验方式 | 检验器                    |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------- |
| INV-1  | 只保留当前 provider 中明确选择的型号，不从静态表回退；provider 不可用报错                                                                                                                         | 测试     | `spec/acceptance.test.ts` |
| INV-2  | 没有模块级单例：两份运行时对象图之间 provider script、Cloud 绑定、目录缓存一概不串                                                                                                                               | 测试     | `spec/acceptance.test.ts` |
| INV-3  | 未注册的 Cloud 服务直接报 `cloudNotConnected`，不回落 OpenRouter，也不换另一个 Velar 服务                                                                                                                        | 测试     | `spec/acceptance.test.ts` |
| INV-4  | 可移植面不发现宿主进程：`modelCatalog` 的环境值只能由调用方显式给，本包从不读 `process.env`                                                                                                                      | 测试     | `spec/acceptance.test.ts` |
| INV-5  | 缺凭据是错误码不是文案：`ModelErrorCodes.credentialMissing`，调用方按码分支                                                                                                                                      | 测试     | `spec/acceptance.test.ts` |
| INV-6  | agent 侧入口收 `unknown` 并在那里一次性收窄：形状不对当场拒绝，不做业务回退                                                                                                                                      | 测试     | `spec/acceptance.test.ts` |
| INV-7  | 内核 wire 面只开 `supports_provider` 一条操作，入参严格解析，未知字段当场拒绝                                                                                                                                    | 测试     | `spec/acceptance.test.ts` |
| INV-8  | 服务商元数据不得提供静态型号候选或首次默认型号；公开快照保持隔离                                                                                                                                     | 测试     | `spec/acceptance.test.ts` |
| INV-9  | token 账本永远非负；缓存读写分项独立计价；缺失单价或用量时完整费用保持未知并保留已知小计，不按其他模型约价                                                                                                                                                 | 测试     | `spec/acceptance.test.ts` |
| INV-10 | 文件分工与对外边界不塌：合同、类型、常量分开且接口成员有中文说明；实现一类一文件、类实现接口、按登记分层引用；utils 只放带中文说明的函数与常量；对外入口只转发，类、utils 函数、内部接口不出包；环境变量全部登记 | 门禁     | `check:module-ownership`  |
| INV-11 | `./catalog` 与 `./contracts` 的整条引用链不碰 Node 内置模块、不读宿主进程环境；根入口不出任何类                                                                                                                  | 门禁     | `check:model-arch`        |
| INV-12 | 供应商凭据验证复用 Model 协议：缺密钥不发请求，OpenRouter 使用鉴权端点，超时包含错误正文读取；目录和凭据探测的错误正文超限时仅按 HTTP 状态报告 | 测试 | `spec/acceptance.test.ts`、`test/provider-model-catalog-service.test.ts` |
| INV-13 | 思考摘要只转给宿主展示：同一条响应只认一路来源（SDK 思考分片或 Chat Completions 原始分块），分段之间空一行；超出上限只停转发，不判失败                                                                           | 测试     | `spec/acceptance.test.ts` |
| INV-14 | 档位被拒时往下退档重发，明确不接受思考字段时直接去掉该字段，能用的档仅在同一份运行时的相同供应商、型号、已解析端点与凭据之间记住，并发迟到拒绝不抬高已确认上限；与思考档位无关的 400（含加密状态、签名、reasoning.context）或网关错误正文超限时原样交出，不重发且不污染记住的档位 | 测试 | `spec/acceptance.test.ts`、`test/chat-reasoning.test.ts`、`test/reasoning-levels.test.ts` |
| INV-15 | OpenAI 使用 `prompt_cache_key`，OpenRouter 使用 `session_id`，其余线路的会话键按各自协议处理，内部命名空间不出线 | 测试 | `spec/acceptance.test.ts` |

| INV-16 | Responses 适配器传递用户选择的 high / max 推理档位，移除不兼容的采样参数 | 测试 | `spec/acceptance.test.ts` |
| INV-17 | 内置适配器使用供应商自动缓存。支持顶层开关的协议由适配器启用。明确拒绝可选字段时，当前连接仅去掉该字段再提交一次，保留消息、工具与用量；Chat 流最终用量与原始计数一致时按明确上报的缓存分项记账，缺失不补零、写入不算读取；OpenAI Responses 仅在明确缺少端点时回退到 Chat Completions | 测试 | `spec/acceptance.test.ts`、`test/prompt-cache-estimate.test.ts`、`test/provider-wire-policy.test.ts` |
| INV-18 | 原生 Responses 完整文本响应的加密推理和消息阶段按原顺序保存；仅同驱动、同供应商型号和完整原文匹配时以 store=false 重放，截断响应不发布状态，密文不按文本字节计费估算且其容量不受文本校准缩小 | 测试 | `spec/continuation.test.ts` |

| INV-19 | Responses 缺少终端的 EOF 保留部分正文、用量未知并标为可恢复中断；失败终端按明确的瞬时机器码或仅含机器码的诊断给出有限重试资格，永久错误码和取消优先，未知错误不猜测；终端已报告用量在后续失败时仍保留，真实失败文案和拒绝原因不被笼统 other 覆盖；原始失败的有界诊断不依赖 SDK 对外围字段的识别，无效或超长字段不截断推断，不接受失败响应的产物 | 测试 | `test/stream-interruption.test.ts`、`test/responses-terminal.test.ts` |

| INV-20 | 内置 OpenAI Responses 收到完整 completed/incomplete/failed SSE 终端后向 SDK 正常 EOF，usage、continuation 和错误仍由 SDK 校验；只将终端尾 CR 补 LF 为等价分隔符，不等待无关传输尾流；单事件原始字节上限 16 MiB，超限失败，半帧不算成功，取消清理不阻塞终端 | 测试 | `test/responses-terminal.test.ts` |

| INV-21 | 原生工具定义参与 live 请求与内容指纹，持久审计仅保留有界元数据；驱动只交付完整且已声明的调用。Responses 与 Chat 的调用/回执逐一匹配，已绑定的结果正文原样进入工具回包并只发送一次，保持历史内容编码，未绑定时使用原回执；延续状态不能隐藏额外动作；请求估算文本的 UTF-8 字节分项可加总。已知编码的路由按工作、历史、记忆和紧急整理隔离校准及超窗重置，用无图真实输入校准 BPE 与附加开销；已见长度内比较覆盖全部样本的增长与固定开销上界，范围外不外推趋势，保留文本计数下界、10% 余量与独立不透明容量，编译器不二次缩小；超窗重置且旧代迟到用量不恢复校准，真实用量独立记录 | 测试 | `test/native-tools.test.ts`、`test/input-estimator.test.ts`、`test/act-compiler.test.ts` |

| INV-22 | SDK 的有界 JSON responseBody 中永久失败机器码优先于可重试 HTTP 状态；客户端收到服务端错误文案，未知或无效正文与请求字段不被序列化进诊断 | 测试 | `test/stream-interruption.test.ts` |

| INV-23 | 模型选择只必填供应商与模型；类型入口和 unknown 入口均从当次系统配置解析未覆盖的凭据与地址，单次覆盖不改写配置，停用或缺失供应商仍拒绝执行；环境与目录默认值接受缺席覆盖 | 测试 | `spec/acceptance.test.ts` |

| INV-24 | 供应商零等待和短等待不能清除本地指数退避，较长提示在配置上限内生效 | 测试 | `test/ModelProfilesAndUsage.test.ts` |
