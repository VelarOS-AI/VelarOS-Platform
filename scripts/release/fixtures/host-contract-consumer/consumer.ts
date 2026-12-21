import { createActRunService,type ActRunEvent,type ActRunServiceOptions } from '@velaros-ai/velaros/agent'
import type { ApprovalPort } from '@velaros-ai/velaros/kernel'
import { createModelRequestClient } from '@velaros-ai/velaros/model'
import { createRuntime,type VelarosRuntimeOptions } from '@velaros-ai/velaros'
import { createNodeExecutionEnvironment } from '@velaros-ai/velaros/node'
import { ComputerInputLimits,type ComputerPoint } from '@velaros-ai/capabilities/computer/contracts'
import { shellCommandPolicy,type LocalShellHostApi } from '@velaros-ai/velaros/execution'
import { createLocalShellHost } from '@velaros-ai/velaros/execution/local'
import {
createMemoryStore,
memoryOperations,
type MemoryOperationContext,
type MemoryScopeApi,
type MemoryStoreApi,
} from '@velaros-ai/velaros/memory'
import { officeOperations,type OfficeOperationContext } from '@velaros-ai/capabilities/office'
import type { OfficeEnvironmentInspection,OfficeWritten } from '@velaros-ai/capabilities/office/contracts'
import { languageQueries,projectCapabilityPorts,type LanguageReadPort,type LanguageToolContext,type ProjectHostPort } from '@velaros-ai/capabilities/project'
import type { ModuleCatalogPort, SystemOperationPage } from '@velaros-ai/velaros/act/system'
import { sessionsOperations,type SessionsOperationContext,type SessionsSpacePort } from '@velaros-ai/capabilities/sessions'
import type { SessionAnswer,SessionPeer,SessionTold } from '@velaros-ai/capabilities/sessions/contracts'
import { webOperations,type WebOperationContext,type WebPage,type WebSpacePort } from '@velaros-ai/capabilities/web'
import type { WebPageText,WebSearchResults } from '@velaros-ai/capabilities/web/contracts'

// 空间由宿主自己装：共用能力的项目端口从 projectCapabilityPorts 取，本机实现从各单元的 `./local` 入口取，再接成代码面的能力端口。
declare const projectHost: ProjectHostPort
declare const approval: ApprovalPort
const localShell: LocalShellHostApi = createLocalShellHost({ cwd: '/workspace/example' })
const node = createNodeExecutionEnvironment({cwd:'/workspace/example', directory:'/tmp/host-contract',host:localShell})
void [node, shellCommandPolicy.analyze('ls -la').isReadOnly, projectCapabilityPorts.images(projectHost)]

declare const source: LanguageReadPort
const languageContext: LanguageToolContext = {
  abortSignal: new AbortController().signal,
  project: {
    getRootPath: () => '/workspace/example',
    kernel: async () => source,
  },
}
void languageQueries.run({ action: 'find_symbols' }, languageContext)

// 办公文档在 velaros 的 office 单元里：宿主把环境探测接到空间端口上，操作交回声明好的回执。
declare const inspectFromHost: (commands?: string[]) => Promise<OfficeEnvironmentInspection>
declare const officeContext: OfficeOperationContext
const inspectForOffice: OfficeOperationContext['office']['inspectEnvironment'] = inspectFromHost
const wordWritten: Promise<OfficeWritten> = officeOperations.createWord({ outputPath: 'report.docx', content: '# 周报' }, officeContext)
void [inspectForOffice, wordWritten]

// 记忆在 velaros 的 memory 单元里：宿主给根目录造一个记忆库，按会话的作用域取一份；三个操作经调用上下文里的作用域端口读写。
const memoryStore: MemoryStoreApi = createMemoryStore({ root: '/srv/velaros/memory' })
const memoryScope: MemoryScopeApi = memoryStore.scope('project:/srv/project')
const memoryContext: MemoryOperationContext = { abortSignal: new AbortController().signal, memory: memoryScope }
void [memoryScope.list(), memoryStore.listScopes(), memoryOperations.list(memoryContext)]

// 网上查资料在 velaros 的 web 单元里：宿主给不显示的页面与用户的搜索引擎，两个操作交回声明好的结果。
declare const hiddenPage: WebPage
const webSpace: WebSpacePort = { openPage: async () => hiddenPage, searchEngine: () => 'bing' }
const webContext: WebOperationContext = { abortSignal: new AbortController().signal, web: webSpace }
const searched: Promise<WebSearchResults> = webOperations.search({ query: '发布说明', limit: 5 }, webContext)
const readPage: Promise<WebPageText> = webOperations.read({ url: 'https://example.com/', maxChars: 2000 }, webContext)
void [searched, readPage]

// 会话之间交活、传话在 velaros 的 sessions 单元里：宿主给绑在发问会话上的端口，三个操作交回宿主的结果。
declare const sessionsPort: SessionsSpacePort
const sessionsContext: SessionsOperationContext = { abortSignal: new AbortController().signal, sessions: sessionsPort, approveTask: async () => false }
const peersListed: Promise<SessionPeer[]> = sessionsOperations.list(sessionsContext)
const answered: Promise<SessionAnswer> = sessionsOperations.ask({ to: 'browser-1', task: '读取当前页面标题' }, sessionsContext)
const toldPeer: Promise<SessionTold> = sessionsOperations.tell({ to: 'browser-1', message: '换地址' }, sessionsContext)
void [peersListed, answered, toldPeer]

// 按需系统操作与精确声明使用相同的公开名称。
declare const catalog: ModuleCatalogPort
const matches: SystemOperationPage = catalog.search({ query: 'store.get', space: 'system' })
for (const hit of matches.items) catalog.describe({ module: hit.module, exports: [hit.operation] })

// 主循环与正式装配均从声明入口消费，业务能力沿 Kernel 调用。
declare const loop:ActRunServiceOptions
declare const runtimeOptions:VelarosRuntimeOptions
const service=createActRunService(loop)
const events:AsyncIterable<ActRunEvent>=service.submit('检查发布后的正式入口')
const runtime=createRuntime(runtimeOptions)
const point:ComputerPoint={x:10,y:20,coordinateSpace:'global'}
void [events,runtime,createModelRequestClient,point,ComputerInputLimits.clickCount]

// blobName 是兼容增量：旧事件仍能构造，两个公开入口都能读取新身份。
type RootPreview = import('@velaros-ai/velaros/agent').ActPreview
type ContractPreview = import('@velaros-ai/velaros/agent/contracts').ActPreview
type ContractEvent = import('@velaros-ai/velaros/agent/contracts').ActRunEvent
const legacyProgram: Extract<RootPreview, { type: 'program' }> = {
  type: 'program', index: 0, kind: 'blobs', phase: 'start', text: '',
}
const namedProgram: ContractPreview = { ...legacyProgram, blobName: 'document' }
const legacyEvent: ActRunEvent = { ...legacyProgram, runId: 'run' }
const namedEvent: ContractEvent = { ...legacyEvent, blobName: 'document' }
const previewName: string | undefined = namedProgram.blobName
const eventName: string | undefined = namedEvent.blobName
// @ts-expect-error 原文身份必须是字符串，不能放宽为任意类型。
const invalidProgram: RootPreview = { ...legacyProgram, blobName: 1 }
// @ts-expect-error 运行事件保留同样的身份类型约束。
const invalidEvent: ContractEvent = { ...legacyEvent, blobName: 1 }
void [previewName, eventName, invalidProgram, invalidEvent]
