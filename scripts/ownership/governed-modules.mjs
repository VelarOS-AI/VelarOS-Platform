// 模块结构登记：哪些包已进入治理，工具、契约、类型、实现、工具函数各放在哪。
// 方案正文见 docs/architecture/module-ownership.md；本文件是门禁的单一来源。
//
// 字段：
//   directory       相对 packages/ 的目录
//   unit            能力单元的目录名（不填就是普通模块）：几件能力按目录放在同一个包里，共用一份清单与许可；
//                   源码根是 packages/<directory>/<unit>/（不是 src/），其余路径字段仍相对包根写；name 写成「包名/单元」
//   packageEntry    能力单元承载包的根入口；仍按该单元源码目录执行完整治理
//   name            包名
//   toolsFile       工具文件（相对包根，没有工具的包不填）：全部工具定义都在这一个文件里，外加它们的分组与挂载。人最先看的地方，改了要在差量报告里点名；
//   contract        对外合同目录：provides/requires/constants（代码面能力另有生成的 surface.ts）——provides.ts 产品面（交出去的整件能力；类实现的 API 定义在类上方，这里 re-export 登记，
//                   没有类的公开接口直接声明在这里）、requires.ts 注入面（宿主要塞进来的东西）、constants.ts 约定的常量表（工具身份、错误码、
//                   环境变量表、公开上限）。改这三个文件等于改对外契约
//   types           类型目录或单文件：只放类型、一个值都没有，按域分文件；哪些出包由合同的签名闭包决定。
//                   可移植文件 = types/<portable> + contract/constants.ts：不 import（可移植类型文件只许从常量表 import type）、不用 Node 类型、不带函数成员
//   portable        单一可移植数据文件（相对 types，可选），供整文件导出与无行为检查；多份数据按职责留在 types，入口逐项 export type，公开数据必须属于签名闭包
//   impl            实现目录：默认扁平，文件较多时按域分组，每个子目录至少直接放三个源文件。一个类一个文件，文件名就是类名（工具文件除外，它不放类）；
//                   每个类实现一个接口（公开的定义在类上方并在 provides.ts 登记，注入面的在 requires.ts），公开成员不超出接口，私有方法必须用到实例状态
//   utils           纯工具函数目录或单文件：按类别组织，子目录至少直接放三个源文件；只放函数和常量，每个函数上方一句中文说明，只引 utils、types 与合同
//   tuning          可调参数文件（相对 utils，没有可调参数的包不填）：超时、缓冲、保留条数、缺省条数、阈值集中在这一个冻结表里，每项一句说明、每项有人用；
//                   数字缺省值不许散在 impl 与 utils。对外承诺的上限不在这里，在 contract/constants.ts
//                   （对外入口不登记：入口文件就是 src 根上的那几个 .ts，与 package.json 的 exports 一一对应，
//                   入口按能力单元或运行环境边界登记；它们编译成 dist/<名>.js 与 dist/<名>.d.ts）
//   browserSafeEntries  会被渲染进程加载的入口（模块源码根上的入口文件名，嵌套子路径写成 protocol/message.ts）：整条引用链不许出现 Node 内置模块
//   environmentTable    常量表里登记环境变量的表名（不读环境变量的包不填；不填时代码里出现环境变量名就拦）
//   environmentPrefixes 除 VELAROS_ 外还要扫的环境变量前缀（读别人定义、改不了的名字时才填）：只扩大扫描面，不是豁免，
//                       登记的名字照样要有人用、代码里的名字照样要先登记；新起的变量名一律 VELAROS_
//   hostPort            注入面里的端口接口名；端口只放真会被调的方法，门禁从模型面入口（surfaceFile，没有就是 toolsFile）出发沿 import 核对
//   hostPortField       调端口时的字段名（ctx.<字段>.方法 或 this.<字段>.方法）；登记了 hostPort 就必须写
//   surfaceFile         模型面入口（相对包根）：代码面能力的操作类，或空间的装配表；端口可达性从这里出发。一个单元出几件能力、各有操作类时写成数组
//   root                单元源码根（相对包根），单元目录不在包根时才填，比如 core 的 src/<单元>
//   assets              单元里随包发布的非 TypeScript 资产目录（只有能力单元填，写单元目录下的目录名）：比如 helper 脚本。门禁不扫里面的文件，
//                       但它必须真在、并且写进包清单的 files（`<单元>/<目录>`），不然装出来的包里没有它
//   status              'migrating' 表示正在按标准改造：问题照查照报条数，不计入失败（改造完删掉这一项）
//   lazyImports         允许动态 import() 的目标（不填的包一条都不许有）：每项 { specifier, file, reason }——
//                       specifier 是 import() 里的字符串原文，file 是唯一允许加载它的源文件（相对包根），
//                       reason 一句话写清为什么必须懒加载。登记过的目标必须真有人加载，没人用的要删
//   layers          实现文件的分层（文件名），从上到下；上层可以引下层与同层，下层不许引上层；每个实现文件都要登记在某一层
//   toolDefiner     定义工具的函数名；它只许在工具文件里被调用，保证工具定义一个不漏都在那里
//   （模块说明不用登记：就是模块根目录的 README.md，见 docs/architecture/module-readme.md）
//   design          现行设计章节，仓库相对 Markdown 路径及稳定标题锚点
//   invariants      不变量登记表
//   acceptance      验收测试文件；每条「测试」档不变量都要在这里有以编号开头的用例
export const GovernedModules = [
  {
    directory: 'velaros',
    unit: 'features',
    name: '@velaros-ai/velaros/features',
    design: 'docs/architecture/product-capabilities.md#features',
    contract: 'features/contract',
    types: 'features/types',
    impl: 'features/impl',
    utils: 'features/utils',
    layers: [['FeaturesOperations.ts', 'FeatureManifestSdk.ts']],
    primitiveSurface: true,
    browserSafeEntries: ['contracts.ts'],
    surfaceFile: 'features/impl/FeaturesOperations.ts',
    hostPort: 'FeatureHost',
    hostPortField: 'features',
    invariants: 'features/spec/invariants.md',
    acceptance: 'features/spec/acceptance.test.ts',
  },
  {
    directory: 'velaros',
    unit: 'act/bridge',
    name: '@velaros-ai/velaros/act/bridge',
    design: 'docs/architecture/runtime-components.md#act-bridge',
    contract: 'act/bridge/contract',
    types: 'act/bridge/types.ts',
    impl: 'act/bridge/impl',
    utils: 'act/bridge/utils',
    layers: [['ExternalModelDriver.ts', 'BridgeProtocol.ts']],
    browserSafeEntries: ['contracts.ts'],
    invariants: 'act/bridge/spec/invariants.md',
    acceptance: 'act/bridge/spec/acceptance.test.mjs',
  },
  {
    directory: 'velaros',
    unit: 'skills',
    name: '@velaros-ai/velaros/skills',
    design: 'docs/architecture/product-capabilities.md#skills',
    contract: 'skills/contract',
    types: 'skills/types',
    impl: 'skills/impl',
    utils: 'skills/utils',
    layers: [
      [
        'SkillRegistry.ts',
        'SkillComposition.ts',
        'SkillCapabilityModules.ts',
        'NpmSkillInstaller.ts',
        'SkillSession.ts',
      ],
      ['BuiltinSkills.ts'],
      ['SkillPackageFiles.ts'],
    ],
    browserSafeEntries: ['contracts.ts'],
    assets: ['resources'],
    invariants: 'skills/spec/invariants.md',
    acceptance: 'skills/spec/acceptance.test.ts',
  },
  {
    directory: 'velaros',
    unit: 'act/runtime',
    name: '@velaros-ai/velaros/act/runtime',
    diagnosticLanguage: 'en',
    design: 'docs/architecture/platform-runtime.md#act-runtime',
    contract: 'act/runtime/contract',
    types: 'act/runtime/types',
    impl: 'act/runtime/impl',
    utils: 'act/runtime/utils',
    layers: [
      [
        'CapabilityModules.ts',
        'ProgramContext.ts',
        'ExecutionProgress.ts',
        'ExecutionQueue.ts',
        'ActEventProjector.ts',
        'BudgetedModelDriver.ts',
        'ModelToolRuntime.ts',
        'ModelToolActivation.ts',
        'MemoryConsolidation.ts',
        'SessionTaskHistory.ts',
        'AuxiliaryAgent.ts',
        'ContextMaintenance.ts',
        'AutomaticContext.ts',
        'ModelPool.ts',
        'ContextPatchStore.ts',
        'SessionGoal.ts',
        'RuntimeSession.ts',
        'SessionExecutions.ts',
        'ProgramCatalog.ts',
        'ContextMemory.ts',
        'SessionNotes.ts',
        'SessionControl.ts',
        'ActiveContext.ts',
        'ScriptTurnDecoder.ts',
        'NativeTurnDecoder.ts',
        'McpClientConnection.ts',
        'RuntimeTrace.ts',
        'RuntimeReports.ts',
        'ProgramAccountingLedger.ts',
        'RecentContext.ts',
        'StandardModules.ts',
        'NodeExecutionEnvironment.ts',
        'RuntimeBootstrap.ts',
        'SessionExecutionBinding.ts',
        'NodeRuntime.ts',
        'NodeRuntimeBinding.ts',
        'ChildTaskMaterials.ts',
        'EventDelivery.ts',
        'EffectScheduler.ts',
        'RuntimeDiagnostics.ts',
        'ComposedRuntime.ts',
      ],
    ],
    invariants: 'act/runtime/invariants.md',
    acceptance: 'act/runtime/test/runtime.test.mjs',
    packageEntry: true,
    browserSafeEntries: ['contracts.ts', 'renderer.ts'],
    tuning: 'tuning.ts',
  },
  {
    directory: 'velaros',
    unit: 'act/system',
    name: '@velaros-ai/velaros/act/system',
    design: 'docs/architecture/product-capabilities.md#act-system',
    contract: 'act/system/contract',
    types: 'act/system/types',
    impl: 'act/system/impl',
    utils: 'act/system/utils',
    surfaceFile: [
      'act/system/impl/EnvironmentOperations.ts',
      'act/system/impl/GoalOperations.ts',
      'act/system/impl/ModulesOperations.ts',
      'act/system/impl/ProgramsOperations.ts',
      'act/system/impl/ExecutionsOperations.ts',
      'act/system/impl/SystemMemoryOperations.ts',
      'act/system/impl/StoreOperations.ts',
      'act/system/impl/ContextMaterialsOperations.ts',
    ],
    layers: [
      ['SystemModules.ts'],
      [
        'EnvironmentModule.ts',
        'GoalModule.ts',
        'ModulesModule.ts',
        'ProgramsModule.ts',
        'ExecutionsModule.ts',
        'MemoryModule.ts',
        'ContextModule.ts',
        'StoreModule.ts',
      ],
      [
        'EnvironmentOperations.ts',
        'EnvironmentRegistry.ts',
        'GoalOperations.ts',
        'ModulesOperations.ts',
        'ProgramsOperations.ts',
        'ExecutionsOperations.ts',
        'SystemMemoryOperations.ts',
        'StoreOperations.ts',
        'ContextMaterialsOperations.ts',
        'SystemCatalog.ts',
        'ContextMaintenanceState.ts',
        'StoreSession.ts',
      ],
      ['EnvironmentFiles.ts'],
    ],
    invariants: 'act/system/spec/invariants.md',
    acceptance: 'act/system/spec/acceptance.test.mjs',
  },
  {
    directory: 'velaros',
    unit: 'act/search',
    name: '@velaros-ai/velaros/act/search',
    design: 'docs/architecture/product-capabilities.md#act-search',
    contract: 'act/search/contract',
    types: 'act/search/types.ts',
    impl: 'act/search/impl',
    utils: 'act/search/utils',
    surfaceFile: ['act/search/impl/SearchOperations.ts', 'act/search/impl/EvidenceOperations.ts'],
    layers: [
      ['SearchModule.ts', 'EvidenceModule.ts', 'AdvancedSearch.ts'],
      ['SearchOperations.ts', 'EvidenceOperations.ts', 'SearchActivation.ts'],
    ],
    invariants: 'act/search/spec/invariants.md',
    acceptance: 'act/search/spec/acceptance.test.mjs',
    tuning: 'tuning.ts',
  },
  {
    directory: 'velaros',
    unit: 'act/agents',
    name: '@velaros-ai/velaros/act/agents',
    design: 'docs/architecture/runtime-components.md#act-agents',
    contract: 'act/agents/contract',
    types: 'act/agents/types',
    impl: 'act/agents/impl',
    utils: 'act/agents/utils',
    surfaceFile: [
      'act/agents/impl/AgentsOperations.ts',
      'act/agents/impl/InteractionOperations.ts',
      'act/agents/impl/WidgetOperations.ts',
    ],
    layers: [
      ['AgentsModule.ts', 'InteractionModule.ts', 'WidgetModule.ts'],
      [
        'AgentsOperations.ts',
        'InteractionOperations.ts',
        'InteractionQuestions.ts',
        'WidgetOperations.ts',
      ],
    ],
    invariants: 'act/agents/spec/invariants.md',
    acceptance: 'act/agents/spec/acceptance.test.mjs',
  },
  {
    directory: 'context',
    name: '@velaros-ai/context',
    design: 'docs/architecture/runtime-components.md#context',
    contract: 'src/contract',
    types: 'src/types',
    impl: 'src/impl',
    utils: 'src/utils',
    tuning: 'tuning.ts',
    layers: [
      ['ContextViewSession.ts', 'LocalContextStorage.ts', 'TurnContextSessionLedgers.ts'],
      [
        'ContextEvidenceBuilder.ts',
        'SessionContext.ts',
        'ContextInvocationJournal.ts',
        'LocalStoreStorage.ts',
        'LocalContextObjects.ts',
        'TurnContextLedger.ts',
      ],
      ['EvidenceAccess.ts', 'TurnContextAppendHub.ts'],
    ],
    browserSafeEntries: ['index.ts', 'contracts.ts'],
    invariants: 'spec/invariants.md',
    acceptance: 'test/context.test.mjs',
  },
  {
    directory: 'agent',
    name: '@velaros-ai/agent',
    design: 'docs/architecture/runtime-components.md#agent',
    contract: 'src/contract',
    types: 'src/types',
    impl: 'src/impl',
    utils: 'src/utils',
    tuning: 'tuning.ts',
    layers: [
      ['AgentSupervisor.ts', 'ActRunService.ts'],
      ['ActLoop.ts'],
      ['ContextPlanner.ts', 'UserImageUploads.ts'],
    ],
    browserSafeEntries: ['contracts.ts'],
    invariants: 'spec/invariants.md',
    acceptance: 'spec/acceptance.test.ts',
  },
  {
    directory: 'core',
    name: '@velaros-ai/core',
    design: 'docs/architecture/core-and-storage.md#core',
    contract: 'src/contract',
    types: 'src/types',
    impl: 'src/impl',
    utils: 'src/utils',
    // 基础函数、错误构造器和旧版可构造原语由 provides 逐项登记。
    primitiveSurface: true,
    directUtilityExports: true,
    legacyStaticMembers: ['TimerScope.sleep'],
    environmentTable: 'CoreEnvironmentVariables',
    environmentPrefixes: ['SystemRoot'],
    tuning: 'tuning.ts',
    browserSafeEntries: [
      'index.ts',
      'assert.ts',
      'error.ts',
      'result.ts',
      'utils/ExclusiveSqliteLock.ts',
      'utils/KeyedSerialQueue.ts',
      'utils/TimerScope.ts',
      'utils/data/array.ts',
      'utils/data/errors.ts',
      'utils/io/fetchWithTimeout.ts',
      'utils/data/json.ts',
      'utils/data/mapDefined.ts',
      'utils/data/nullish.ts',
      'utils/data/number.ts',
      'utils/data/optionalWhen.ts',
      'utils/data/shortReferenceId.ts',
      'utils/data/string.ts',
      'utils/data/textDiff.ts',
      'utils/data/unknownJsonRecord.ts',
    ],
    layers: [
      ['NodeProcessControl.ts'],
      [
        'FileSecretBox.ts',
        'ExclusiveSqliteLock.ts',
        'KeyedSerialQueue.ts',
        'TimerScope.ts',
        'SystemProxyTransport.ts',
      ],
      ['AppError.ts'],
    ],
    invariants: 'spec/invariants.md',
    acceptance: 'test/core-boundary.test.ts',
  },
  {
    directory: 'core',
    unit: 'logger',
    root: 'src/logger',
    name: '@velaros-ai/core/logger',
    design: 'docs/architecture/core-and-storage.md#core-logger',
    contract: 'src/logger/contract',
    types: 'src/logger/types',
    impl: 'src/logger/impl',
    utils: 'src/logger/utils',
    tuning: 'tuning.ts',
    // 原日志构造器和工厂沿用现有调用合同。
    primitiveSurface: true,
    browserSafeEntries: ['index.ts'],
    layers: [
      ['LogRuntime.ts', 'Logger.ts'],
      ['ConsoleStreamGuard.ts', 'LogAssertionError.ts'],
      ['LogError.ts'],
    ],
    invariants: 'src/logger/spec/invariants.md',
    acceptance: 'src/logger/test/logger-runtime.test.ts',
  },
  {
    // Core 子单元按各自源码根治理，共用 Core 的包清单。
    directory: 'core',
    unit: 'platform',
    root: 'src/platform',
    name: '@velaros-ai/core/platform',
    design: 'docs/architecture/core-and-storage.md#core-platform',
    // 没有工具：不登记 toolsFile、toolDefiner、hostPort
    contract: 'src/platform/contract',
    types: 'src/platform/types',
    portable: 'platform.ts',
    impl: 'src/platform/impl',
    utils: 'src/platform/utils',
    browserSafeEntries: ['index.ts', 'contracts.ts'],
    environmentTable: 'PlatformEnvironmentVariables',
    layers: [
      // 兼容层与共享资源目录互不依赖
      ['PlatformCompatibility.ts', 'VelarOSSharedResources.ts'],
    ],
    invariants: 'src/platform/spec/invariants.md',
    acceptance: 'src/platform/spec/acceptance.test.ts',
  },
  {
    directory: 'core',
    unit: 'text-files',
    root: 'src/text-files',
    name: '@velaros-ai/core/text-files',
    design: 'docs/architecture/core-and-storage.md#core-text-files',
    // 没有工具：不登记 toolsFile、toolDefiner、hostPort
    contract: 'src/text-files/contract',
    types: 'src/text-files/types',
    portable: 'text-files.ts',
    impl: 'src/text-files/impl',
    utils: 'src/text-files/utils',
    tuning: 'tuning.ts',
    // 根入口读写磁盘，只给 Node；渲染进程只能加载可移植数据
    browserSafeEntries: ['contracts.ts'],
    layers: [
      // 文件读写：原子替换、有界读、流式读，编解码交给下一层
      ['TextFileIo.ts'],
      // 编解码：认编码、严格解码、无损写回
      ['TextCodec.ts'],
      // 一次流式编码识别
      ['TextEncodingProbe.ts'],
      // 按块严格解码一段字节流
      ['TextStreamDecoder.ts'],
    ],
    invariants: 'src/text-files/spec/invariants.md',
    acceptance: 'src/text-files/spec/acceptance.test.ts',
  },
  {
    directory: 'core',
    unit: 'path-rules',
    root: 'src/path-rules',
    name: '@velaros-ai/core/path-rules',
    design: 'docs/architecture/core-and-storage.md#core-path-rules',
    // 没有工具：不登记 toolsFile、toolDefiner、hostPort
    contract: 'src/path-rules/contract',
    types: 'src/path-rules/types',
    portable: 'path-rules.ts',
    impl: 'src/path-rules/impl',
    utils: 'src/path-rules/utils',
    tuning: 'tuning.ts',
    // 遍历要读 .gitignore，根入口只给 Node；渲染进程只能加载可移植数据
    browserSafeEntries: ['contracts.ts'],
    layers: [
      // 遍历忽略策略：找规则根、攒规则、问 git
      ['IgnorePolicy.ts'],
      // .gitignore 的解析与判定
      ['GitignoreRules.ts'],
      // glob 匹配
      ['PathMatcher.ts'],
    ],
    invariants: 'src/path-rules/spec/invariants.md',
    acceptance: 'src/path-rules/spec/acceptance.test.ts',
  },
  {
    directory: 'velaros',
    unit: 'images',
    lazyImports: [
      {
        specifier: '@napi-rs/canvas',
        file: 'images/impl/ImageOverview.ts',
        reason: '仅多图上传首帧需要本地画布，缺少原生组件时保留原预览路径',
      },
    ],
    name: '@velaros-ai/velaros/images',
    design: 'docs/architecture/product-capabilities.md#images',
    contract: 'images/contract',
    types: 'images/types',
    portable: 'images.ts',
    impl: 'images/impl',
    utils: 'images/utils',
    tuning: 'tuning.ts',
    // 根入口读磁盘，只给 Node；renderer 单独准备上传预览。
    browserSafeEntries: ['contracts.ts', 'renderer.ts'],
    // 空间端口：velaros:images 的 view 经 ctx.images 调它；每个方法都必须有操作在调
    hostPort: 'ImageSpacePort',
    hostPortField: 'images',
    surfaceFile: 'images/impl/ImageOperations.ts',
    layers: [
      // 代码面 images 命名空间的 view，与本机看图端口，互不依赖
      ['ImageOperations.ts', 'LocalImagePort.ts', 'ImageUpload.ts', 'ImageOverview.ts'],
    ],
    invariants: 'images/spec/invariants.md',
    acceptance: 'images/spec/acceptance.test.ts',
  },
  {
    directory: 'velaros',
    unit: 'execution',
    name: '@velaros-ai/velaros/execution',
    design: 'docs/architecture/workspace-execution.md#execution',
    contract: 'execution/contract',
    types: 'execution/types',
    portable: 'shell-command.ts',
    impl: 'execution/impl',
    utils: 'execution/utils',
    // 本机宿主可调的超时、缓冲、保留条数、指标阈值，一处改全单元生效
    tuning: 'tuning.ts',
    // 根入口与可移植数据渲染进程都能加载：本机实现只从根入口导出类型，值在只给 Node 的 local 入口
    browserSafeEntries: ['index.ts', 'contracts.ts'],
    // 本机宿主读写的环境变量：代码里出现的每个 VELAROS_* 名字都要登记在这里
    environmentTable: 'ShellEnvironmentVariables',
    // Windows 原生进程宿主（C++ 源码与构建脚本，构建产物放 native/win32-<架构>/）
    assets: ['native'],
    layers: [
      // 本机实现（本机宿主、受约束执行器、命令执行器、shell 选择、受管子进程），互不依赖
      ['local/'],
      // 命令策略与审批请求互不依赖，上面那一层与演练沙箱共用
      ['ShellCommandPolicy.ts', 'ShellCommandApproval.ts'],
    ],
    invariants: 'execution/spec/invariants.md',
    acceptance: 'execution/spec/acceptance.test.ts',
  },
  {
    directory: 'velaros',
    unit: 'sandbox',
    name: '@velaros-ai/velaros/sandbox',
    design: 'docs/architecture/workspace-execution.md#sandbox',
    contract: 'sandbox/contract',
    types: 'sandbox/types',
    portable: 'rehearsal-sandbox.ts',
    impl: 'sandbox/impl',
    utils: 'sandbox/utils',
    tuning: 'tuning.ts',
    // 根入口与可移植数据渲染进程都能加载：本机沙箱只从根入口导出类型，值在只给 Node 的 local 入口
    browserSafeEntries: ['index.ts', 'contracts.ts'],
    // 空间端口：velaros:sandbox 的操作经 ctx.sandbox 调它；每个方法都必须有操作在调
    hostPort: 'SandboxSurfacePort',
    hostPortField: 'sandbox',
    surfaceFile: 'sandbox/impl/SandboxOperations.ts',
    layers: [
      // 代码面 sandbox 命名空间的五个操作（解析作用域、调宿主端口、整形回执），与本机演练沙箱，互不依赖
      ['SandboxOperations.ts', 'LocalSandboxHost.ts'],
      // 落回前的核对、镜像里危险命令的确认请求
      ['RehearsalSandboxRules.ts'],
    ],
    invariants: 'sandbox/spec/invariants.md',
    acceptance: 'sandbox/spec/acceptance.test.ts',
  },
  {
    // 能力单元：项目受治理的文件（velaros:project）与问代码（velaros:code），连同它们底下的项目内核。问代码要用内核的符号表与读取，
    // 离不开这个内核，所以两件放在同一个单元里；项目给共用能力装的端口也在这里，把它们装成项目空间是产品的事
    directory: 'velaros',
    unit: 'project',
    name: '@velaros-ai/velaros/project',
    design: 'docs/architecture/workspace-execution.md#project',
    contract: 'project/contract',
    types: 'project/types',
    portable: 'project.ts',
    impl: 'project/impl',
    utils: 'project/utils',
    tuning: 'tuning.ts',
    browserSafeEntries: ['contracts.ts'],
    // 空间端口：两件工具经 ctx.project 调它；每个方法都必须有操作在调
    hostPort: 'ProjectSpacePort',
    hostPortField: 'project',
    surfaceFile: [
      'project/impl/operations/ProjectFileOperations.ts',
      'project/impl/operations/ProjectCodeOperations.ts',
    ],
    layers: [
      // velaros:project、velaros:code 的操作，项目资源门，项目给共用能力装的端口与验证判据
      ['operations/'],
      // 项目内核
      ['kernel/'],
      ['plugins/'],
      ['transactions/', 'files/', 'strategies/', 'adapters/', 'registries/', 'persistence/'],
      // 语言查询与外部语言服务；只借内核的类型与只读端口。
      ['language/SkillProjectCodeQuery.ts'],
      ['language/ProjectCodeQuery.ts', 'language/ExternalLanguageService.ts'],
      ['language/LanguageQueries.ts', 'language/ExternalLanguageServerClient.ts'],
      ['language/LanguageServiceRegistry.ts'],
      ['language/JsTsLanguageService.ts', 'language/PythonLanguageService.ts'],
      ['language/TypeScriptProjectPool.ts'],
    ],
    invariants: 'project/spec/invariants.md',
    acceptance: 'project/spec/acceptance.test.ts',
  },
  {
    // 能力单元：桌面控制（velaros:computer），连同底下管 Python helper 子进程的运行时与 helper 定位器；
    // 宿主把运行时直接当空间端口交进来（结构上满足），界面要的就绪、屏幕几何、释放也在运行时上
    directory: 'velaros',
    unit: 'computer',
    name: '@velaros-ai/velaros/computer',
    design: 'docs/architecture/product-capabilities.md#computer',
    contract: 'computer/contract',
    types: 'computer/types',
    portable: 'computer.ts',
    impl: 'computer/impl',
    utils: 'computer/utils',
    tuning: 'tuning.ts',
    // 根入口要 child_process 拉起 helper，只给 Node；渲染进程只能加载可移植数据
    browserSafeEntries: ['contracts.ts'],
    environmentTable: 'ComputerEnvironmentVariables',
    // 空间端口：五个操作经 ctx.computer 调它；每个方法都必须有操作在调
    hostPort: 'ComputerSpacePort',
    hostPortField: 'computer',
    surfaceFile: 'computer/impl/ComputerOperations.ts',
    // 随包发布的 Python helper（mac、win、linux 三个平台脚本加共享模块），运行时按平台拉起其中一个
    assets: ['runtime'],
    layers: [
      // 代码面 computer 命名空间的五个操作：入参核对、可用性门禁、结果投影，经空间端口 ctx.computer
      ['ComputerOperations.ts'],
      // 运行时：拉起 Python helper、JSON Lines 协议、按 id 关联请求
      ['ComputerSidecarManager.ts'],
      // helper 定位：按平台与资源根找脚本与自包含 Python
      ['ComputerHelperLocator.ts'],
    ],
    invariants: 'computer/spec/invariants.md',
    acceptance: 'computer/spec/acceptance.test.ts',
  },
  {
    // 能力单元：长期记忆（velaros:memory）：一个作用域一个目录的 Markdown，模型面三个操作；作用域由宿主给，记忆不解释它，只按它隔离
    directory: 'velaros',
    unit: 'memory',
    name: '@velaros-ai/velaros/memory',
    design: 'docs/architecture/core-and-storage.md#memory',
    contract: 'memory/contract',
    types: 'memory/types',
    portable: 'memory.ts',
    impl: 'memory/impl',
    utils: 'memory/utils',
    tuning: 'tuning.ts',
    // 根入口读写磁盘，只给 Node；渲染进程只能加载可移植数据
    browserSafeEntries: ['contracts.ts'],
    // 作用域端口：三个操作经 ctx.memory 调它；每个方法都必须有操作在调
    hostPort: 'MemoryScopePort',
    hostPortField: 'memory',
    surfaceFile: 'memory/impl/MemoryOperations.ts',
    layers: [
      // 代码面 memory 命名空间的三个操作：查取消，再经 ctx.memory 调作用域
      ['MemoryOperations.ts'],
      // 记忆库：根目录下按作用域分目录，列出有记忆的作用域
      ['MemoryStore.ts'],
      // 一个作用域：读写目录里的条目
      ['MemoryScope.ts'],
    ],
    invariants: 'memory/spec/invariants.md',
    acceptance: 'memory/spec/acceptance.test.ts',
  },
  {
    // 能力单元：办公文档（velaros:office），整包并进来的：模型面的九个操作，连同底下的 Word、PowerPoint、Excel、PDF 引擎、
    // 外部转换器（LibreOffice、LaTeX、MarkItDown）与给 Document Renderer 的窄渲染原语
    directory: 'velaros',
    unit: 'office',
    name: '@velaros-ai/velaros/office',
    design: 'docs/architecture/product-capabilities.md#office',
    contract: 'office/contract',
    types: 'office/types',
    portable: 'office.ts',
    impl: 'office/impl',
    utils: 'office/utils',
    tuning: 'tuning.ts',
    // 操作入口按调用加载执行组，渲染入口直接加载引擎；locator 只定位资源。可移植数据才供渲染进程加载。
    browserSafeEntries: ['contracts.ts'],
    environmentTable: 'OfficeEnvironmentVariables',
    // 空间端口：九个操作经 ctx.office 调它；每个方法都必须有操作在调
    hostPort: 'OfficeSpacePort',
    hostPortField: 'office',
    surfaceFile: 'office/impl/OfficeOperations.ts',
    // 随包审过的 PptxGenJS ESM 运行时（带本地安全补丁），经包清单的子路径导入 #pptxgenjs 取用
    assets: ['vendor'],
    layers: [
      // 代码面 office 命名空间的九个操作：入参核对，交给执行类
      ['OfficeOperations.ts'],
      // 执行：Word、PowerPoint、Excel 生成，PDF，预览，Markdown，外部转换器，工作区路径门
      ['operations/'],
      // 运行时：pdfjs 装载、MarkItDown 定位、给 Document Renderer 的渲染面
      ['runtime/'],
    ],
    lazyImports: [
      {
        specifier: './operations/OfficeDocumentOperations.js',
        file: 'office/impl/OfficeOperations.ts',
        reason: '只有实际创建 Word、PowerPoint 或 Excel 时才加载文档生成引擎和共享写队列',
      },
      {
        specifier: './operations/OfficePdfOperations.js',
        file: 'office/impl/OfficeOperations.ts',
        reason: '只有实际调用 PDF 操作时才加载 PDF 引擎、Canvas 与转换执行组',
      },
      {
        specifier: './operations/OfficePreviewOperations.js',
        file: 'office/impl/OfficeOperations.ts',
        reason: '只有实际预览文档时才加载解析和原生渲染引擎',
      },
      {
        specifier: './operations/OfficeMarkdownOperations.js',
        file: 'office/impl/OfficeOperations.ts',
        reason: '只有实际转 Markdown 时才加载转换执行组与默认资源定位器',
      },
    ],
    invariants: 'office/spec/invariants.md',
    acceptance: 'office/spec/acceptance.test.ts',
  },
  {
    // 能力单元：浏览器（velaros:browser、velaros:devtools 与 velaros:cdp），整包并进来的：模型面的三件能力，连同底下的 CDP 驱动、交互 / 页面数据 / 截图 / 性能引擎、
    // Electron 会话运行时、站点工作区、登录墙、用户脚本存储、动作策略与页面脚本；地址栏、偏好、截图策略与 React 合成给渲染进程
    directory: 'velaros',
    unit: 'browser',
    name: '@velaros-ai/velaros/browser',
    design: 'docs/architecture/product-capabilities.md#browser',
    contract: 'browser/contract',
    types: 'browser/types',
    portable: 'browser.ts',
    impl: 'browser/impl',
    utils: 'browser/utils',
    tuning: 'tuning.ts',
    // 渲染进程会加载这两个：可移植数据与渲染进程要的那几件纯策略值
    browserSafeEntries: ['contracts.ts', 'renderer.ts'],
    // 空间端口：三件能力经 ctx.browser 调它（已经绑好会话与站点）；每个方法都必须有操作在调
    hostPort: 'BrowserSpacePort',
    hostPortField: 'browser',
    surfaceFile: [
      'browser/impl/BrowserOperations.ts',
      'browser/impl/DevtoolsOperations.ts',
      'browser/impl/CdpOperations.ts',
    ],
    // 随包的 DevTools 性能引擎（约 2.5 MB 的生成产物），经包清单的子路径导入 #devtools-performance-engine 取用
    assets: ['vendor'],
    layers: [
      // 代码面 browser、devtools、cdp 三个命名空间的操作：入参核对，交给端口
      ['BrowserOperations.ts', 'DevtoolsOperations.ts', 'CdpOperations.ts'],
      // 运行时装配：Electron 运行时
      ['electron/'],
      // 领域引擎：交互、页面数据、截图、性能
      ['engines/'],
      // 协议、会话状态、站点工作区，互不依赖
      ['cdp/', 'session/', 'workspace/'],
      // 纯策略门面与 React 合成
      ['policies/', 'BrowserComposition.ts'],
    ],
    // 性能引擎是 2.5 MB 的 vendor 产物，静态 import 会让每个加载本单元的进程都付这笔钱；
    // 它只在真跑 trace 时才用得到，所以登记成唯一一个懒加载目标。
    lazyImports: [
      {
        specifier: '#devtools-performance-engine',
        file: 'browser/impl/engines/BrowserPerformanceTraceEngine.ts',
        reason: 'vendor DevTools 性能引擎约 2.5 MB，只在解析 trace 与出 insight 时才加载',
      },
    ],
    invariants: 'browser/spec/invariants.md',
    acceptance: 'browser/spec/acceptance.test.ts',
  },
  {
    // 能力单元：网上查资料（velaros:web）：搜索引擎搜、把网页读成文字。浏览器由宿主给（不显示的页面），
    // 这里只有往页面里装地址、跑读取脚本、解跳转链接、整理结果与切分正文，Google 搜不通时换 Bing
    directory: 'velaros',
    unit: 'web',
    name: '@velaros-ai/velaros/web',
    design: 'docs/architecture/product-capabilities.md#web',
    contract: 'web/contract',
    types: 'web/types',
    portable: 'web.ts',
    impl: 'web/impl',
    utils: 'web/utils',
    tuning: 'tuning.ts',
    // 可移植数据渲染进程也能加载；操作只给 Node 宿主
    browserSafeEntries: ['contracts.ts'],
    // 空间端口：search 与 read 经 ctx.web 调它（开不显示的页面、报用户选的搜索引擎）；每个方法都必须有操作在调
    hostPort: 'WebSpacePort',
    hostPortField: 'web',
    surfaceFile: 'web/impl/WebOperations.ts',
    layers: [
      // 代码面 web 命名空间的两个操作：入参核对，经端口开页面、装地址、跑页面脚本
      ['WebOperations.ts'],
    ],
    invariants: 'web/spec/invariants.md',
    acceptance: 'web/spec/acceptance.test.ts',
  },
  {
    // 会话间通信逐次核对任务授权，宿主持有目录、运行归属和等待关系。
    directory: 'velaros',
    unit: 'sessions',
    name: '@velaros-ai/velaros/sessions',
    design: 'docs/architecture/product-capabilities.md#sessions',
    contract: 'sessions/contract',
    types: 'sessions/types',
    portable: 'sessions.ts',
    impl: 'sessions/impl',
    utils: 'sessions/utils',
    // 可移植数据渲染进程也能加载；操作只给宿主
    browserSafeEntries: ['contracts.ts'],
    // 空间端口：三个操作经 ctx.sessions 调它（已经绑在发问的会话上）；每个方法都必须有操作在调
    hostPort: 'SessionsSpacePort',
    hostPortField: 'sessions',
    surfaceFile: 'sessions/impl/SessionsOperations.ts',
    layers: [
      // 代码面 sessions 命名空间的三个操作：查取消、核对入参，交给宿主
      ['SessionsOperations.ts'],
    ],
    invariants: 'sessions/spec/invariants.md',
    acceptance: 'sessions/spec/acceptance.test.ts',
  },
  {
    directory: 'script',
    environmentTable: 'NodeEnvironmentVariables',
    name: '@velaros-ai/script',
    diagnosticLanguage: 'en',
    design: 'docs/architecture/runtime-components.md#script',
    // Script 执行引擎：检查、精确编辑、隔离执行与 Kernel 能力桥；模型入口由 Velaros 装配
    contract: 'src/contract',
    types: 'src/types',
    portable: 'script.ts',
    impl: 'src/impl',
    utils: 'src/utils',
    tuning: 'tuning.ts',
    // 根入口起子进程、跑编译器，只给 Node；渲染进程只能加载可移植数据
    browserSafeEntries: ['contracts.ts'],
    layers: [
      // Kernel 会话编排检查与一次执行
      [
        'KernelScriptSession.ts',
        'ScriptPackageCompiler.ts',
        'ScriptOutputs.ts',
        'ScriptContractCompiler.ts',
      ],
      ['CodeSurfaceSession.ts'],
      // 执行前的检查与隔离运行器
      [
        'CodeProgramChecker.ts',
        'NodeProgramChecker.ts',
        'NodeCodeRunner.ts',
        'NodeExecutable.ts',
        'NodeSubprocessCodeRunner.ts',
      ],
      // 能力转发：操作表与 Kernel 调用统一转换成脚本端口
      ['CapabilityOperationPort.ts', 'KernelInvocationPort.ts', 'NodeRuntimePackages.ts'],
    ],
    invariants: 'spec/invariants.md',
    acceptance: 'spec/acceptance.test.ts',
  },
  {
    directory: 'kernel',
    name: '@velaros-ai/kernel',
    diagnosticLanguage: 'en',
    design: 'docs/architecture/runtime-components.md#kernel',
    // 没有模型面工具：不登记 toolsFile、toolDefiner、hostPort（同 platform）
    contract: 'src/contract',
    types: 'src/types',
    portable: 'kernel.ts',
    impl: 'src/impl',
    utils: 'src/utils',
    tuning: 'tuning.ts',
    // 根入口是进程内内核与模块 SDK，渲染进程要加载；serve、client、remote 三个入口是 Node 专用
    browserSafeEntries: ['index.ts', 'contracts.ts'],
    environmentTable: 'KernelEnvironmentVariables',
    layers: [
      // 进程侧装配：协议服务面、守护进程、本机 RPC、进程内传输、启动器
      ['serve/'],
      // 部署件：瘦客户端、更新器、远程节点两端，互不依赖
      ['client/', 'updater/', 'remote-client/', 'remote-node/'],
      // 进程内内核：模块宿主、唯一调用路径、模块 SDK；不碰 Node 模块
      ['runtime/'],
    ],
    invariants: 'spec/invariants.md',
    acceptance: 'spec/acceptance.test.ts',
  },
  {
    directory: 'model',
    name: '@velaros-ai/model',
    design: 'docs/architecture/runtime-components.md#model',
    // 没有模型面工具：不登记 toolsFile、toolDefiner、hostPort（同 platform、kernel）。
    // 内核只有一个可调用操作 supports_provider，它的定义跟着组合层的内核能力类走。
    contract: 'src/contract',
    types: 'src/types',
    portable: 'model.ts',
    impl: 'src/impl',
    utils: 'src/utils',
    tuning: 'tuning.ts',
    // 根入口的装配链带 node:vm / node:fs，渲染进程只能加载可移植数据与目录逻辑
    browserSafeEntries: ['contracts.ts', 'catalog.ts'],
    lazyImports: [
      {
        specifier: 'gpt-tokenizer/encoding/o200k_base',
        file: 'src/impl/requests/ModelInputEstimator.ts',
        reason: '只在匹配的供应商型号第一次计量时加载 BPE 词表',
      },
      {
        specifier: 'gpt-tokenizer/encoding/cl100k_base',
        file: 'src/impl/requests/ModelInputEstimator.ts',
        reason: '只在匹配的供应商型号第一次计量时加载 BPE 词表',
      },
    ],
    environmentTable: 'ModelEnvironmentVariables',
    layers: [
      // 装配、解析、内核能力；通用请求客户端与产品共用机制（两组互不引用）
      ['composition/', 'requests/'],
      // 各厂商适配器与两个 LanguageModel 包装类
      ['adapters/'],
      // provider 集合、静态目录、环境快照、script 注册表、Cloud 绑定、远端目录服务与缓存
      ['providers/'],
    ],
    invariants: 'spec/invariants.md',
    acceptance: 'spec/acceptance.test.ts',
  },
]

/** 模块卡片必须有的十节标题，顺序不限。 */
/** 模块说明 README.md 的小节：必有用法与入口，约定可选，别的不写（规范见 docs/architecture/module-readme.md）。 */
export const ReadmeSections = { required: ['用法', '入口'], allowed: ['用法', '入口', '约定'] }

/** 一份模块 README 的行数上限：写长了多半是在复述代码或讲历史。 */
export const ReadmeMaxLines = 160

/** 不变量的五档检验方式。「文字」档没有检验器，在卡片里必须计入「未验证」。 */
export const InvariantCheckKinds = ['测试', '类型', '门禁', '运行时', '文字']
