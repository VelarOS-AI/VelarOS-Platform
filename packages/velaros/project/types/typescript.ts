/**
 * TypeScript 语言服务池的包内工作类型：一次解析出来的项目配置、两级缓存的条目、一次 acquire 的凭据。
 * 包含编译器类型，只有项目配置与归属候选经 Node 入口交给编辑器。
 */
import type * as ts from 'typescript'

/** 一个（项目根，tsconfig）解析出来的配置：编译选项、根文件与用来判失效的指纹。 */
export interface TypeScriptProjectConfig {
  /** 展开的源文件名和不随文件增删变化的配置指纹，供编辑器增量同步。 */
  fileNames: string[]
  optionsFingerprint: string
  /** 项目根的绝对路径。 */
  projectRoot: string
  /** 配置所在目录（没有配置时退到最近的 package.json 目录或项目根）。 */
  projectDirectory: string
  /** 命中的 tsconfig / jsconfig 绝对路径；一个都没有时为 `null`。 */
  configPath: Nullable<string>
  /** 解析后的编译选项，已按请求文件做过 allowJs 与模块推断的微调。 */
  compilerOptions: ts.CompilerOptions
  /** 配置展开或从磁盘枚举的根文件，以及本次看到的文件元数据。 */
  sourceTokens: ReadonlyMap<string, string>
  /** 配置声明的项目引用。 */
  projectReferences?: readonly ts.ProjectReference[]
  /** 参与推断的 package.json 路径（最近的那个在前）。 */
  packageJsonPaths: string[]
  /** 编译选项、引用、文件集合与依赖清单的指纹；变了就整项重建。 */
  fingerprint: string
}

/** 配置缓存的一条：解析好的配置加那一刻的磁盘源码快照。 */
export interface TypeScriptProjectCacheEntry {
  /** 缓存键，`项目根\0配置路径`，池与配置缓存同用一把。 */
  cacheKey: string
  /** 解析好的配置。 */
  config: TypeScriptProjectConfig
  /** 磁盘上的源码快照：overlay 退场时按它还原。 */
  diskFiles: Map<string, string>
}

/** 池里一个活的 `ts.LanguageService` 及它的文件表、版本表与 overlay 集合。 */
export interface PooledTypeScriptProject {
  /** 项目根的绝对路径。 */
  projectRoot: string
  /** 语言服务的当前目录。 */
  projectDirectory: string
  /** 这个服务用的编译选项。 */
  compilerOptions: ts.CompilerOptions
  /** 这个服务用的项目引用。 */
  projectReferences?: readonly ts.ProjectReference[]
  /** 磁盘源码快照，overlay 退场时按它还原。 */
  diskFiles: Map<string, string>
  /** 语言服务真正看到的正文（磁盘快照叠上 overlay）。 */
  liveFiles: Map<string, string>
  /** 每个文件的版本号；只在正文真的变了才更新，增量缓存才留得住。 */
  fileVersions: Map<string, number>
  /** 文件视图变化时递增，跨 await 的调用方据此确认它之前借到的视图仍有效。 */
  revision: number
  /** 当前这一轮塞进去的脏文件路径。 */
  overlayPaths: Set<string>
  /** 本项目编译选项对应的默认标准库文件；`null` 表示没有候选目录能提供完整的标准库。 */
  defaultLibFilePath: Nullable<string>
  /** 活的语言服务本体。 */
  service: ts.LanguageService
}

/** 一次 acquire 拿到的凭据：语言服务、它看到的文件，以及这次结果能不能信任类型层。 */
export interface TypeScriptLanguageServiceLease {
  /** 拿到的语言服务。 */
  service: ts.LanguageService
  /** 语言服务看到的全部正文。 */
  files: Map<string, string>
  /** 这个服务用的编译选项。 */
  compilerOptions: ts.CompilerOptions
  /** 这次用到的项目配置。 */
  config: TypeScriptProjectConfig
  /** 为 `false` 时语义诊断会把标准库全局名报成缺失，调用方只能信任语法层结果。 */
  standardLibraryAvailable: boolean
  /**
   * 该服务和它的正文视图是否仍有效。跨 `await` 的调用方需在继续使用前检查。
   */
  isCurrent(): boolean
}

/** 解析一个 tsconfig / jsconfig 的函数；分组时传一份带缓存的实现，同一次分组里每个配置只解析一次。 */
export type ParseTypeScriptConfig = (configPath: string) => Nullable<ts.ParsedCommandLine>

/** 有界扫描得到的配置及其文件集合。 */
export interface TypeScriptConfigCandidate {
  configPath: string
  parsed: ts.ParsedCommandLine
}
