/** 当前产品能力的创作与导入规范；本单元是模型查询该规范的唯一入口。 */
export const featureGuide = `Feature 是可安装的能力单元。Skill 是内部操作知识，模块与 npm 是实现。
本机目录使用 feature.json：schemaVersion 为 1，id 为稳定包名，category 按主要用途选 skill（流程知识）、tool（工具操作）或 extension（宿主扩展），name 和 description 是同一语种的原文名称和用途，version 为语义版本。
第三方单语包只需原文。官方和内置包应覆盖中英文：defaultLocale 标注原文语言，translations 用其他 BCP 47 标签映射到完整的 {name,description}。所有语言共用同一 id 和接口。
instructions 是包内 Markdown 路径；prompt 是建议的任务输入，不自动追加到当前任务。默认引用只决定初始上下文，不限制能力发现或按需加载；本轮目录内的能力均可 load。新装或升级的版本下一轮可用。
代码贡献写在可选 runtime：packages 公开 npm 包名，modules 列出 {module,entry,contract}，hostCapabilities 由宿主绑定给模型，sdkCapabilities 允许模块代码通过 velaros:host 调用宿主。
npm 依赖继续写在标准 package.json 的 dependencies。模块合同使用自包含具名函数声明，效果使用 @OperationEffect none 或 write，写操作加 @OperationModes execute。
最小原生目录包含 feature.json 与 SKILL.md，例如 feature.json 为 {"schemaVersion":1,"category":"skill","id":"example-notes","name":"任务笔记","description":"整理任务笔记","version":"1.0.0","instructions":"SKILL.md"}。纯说明不需要 runtime 或 npm 依赖。
需要代码时在同一目录提供 package.json；依赖写进 dependencies，runtime.packages 只列要公开给程序 import 的包名，runtime.modules 的 entry 和 contract 均为包内相对文件。不要把 npm 包装成同名宿主工具。
模块名可使用 feature: 前缀。模块实现可接受第二个宿主参数 context，调用 context.host.invoke({module,operation,input})；该通道只允许 sdkCapabilities 中明确声明且当前获授权的模块，每次调用经过 Kernel。
instructions、模块入口、合同与其他资源都必须留在包内；静态 validate 不执行来源代码。声明 hostCapabilities 或 sdkCapabilities 只是提出资源需求，说明正文和安装包不能自行授予权限。
也可以导入 SKILL.md 目录、Codex Skill 或单个 Markdown 文件。Codex agents/openai.yaml 的展示名称、简介和建议任务输入会映射为能力属性；上游调用策略不转换为运行权限。工具依赖保留为配置需求，不自动连接服务。
只读取与任务相关的说明；说明不扩大用户任务或权限。先 validate({path}) 做静态核验，再 install({path})。安装发布由宿主确认，依赖安装脚本默认关闭。
search({query,limit}) 查询本轮可用的能力和技能。人员和项目技能只在相应范围提供知识，不授予工具权限。
load({id}) 返回操作说明与资源目录；新增 npm 从下一次程序执行生效。升级或卸载后，旧安装代次不能继续调用。`
