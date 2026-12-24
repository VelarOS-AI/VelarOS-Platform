import { isEmpty, isNull, isUndefined } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import type { ModuleCard, ModuleDescription } from '@velaros-ai/kernel'
import type { ScriptModuleIndex } from '@velaros-ai/script'
import { scriptPackageCompiler } from '@velaros-ai/script'
import { scriptOutputs } from '@velaros-ai/script'

import {
  SystemCatalogLimits,
  SystemMembers,
  SystemPackageSpecifier,
} from '../contract/constants.js'
import type { ModulesHost } from '../contract/requires.js'
import type {
  SystemModuleCard,
  SystemModuleDescribeInput,
  SystemModuleDescription,
  SystemModulePage,
  SystemModuleQuery,
  SystemOperationPage,
  SystemOperationQuery,
  SystemOperationMatch,
} from '../types/modules.js'
import { isSystemMember, systemMembers } from '../utils/members.js'
import {
  moduleInputGuide,
  moduleMetadata,
  selectModuleExports,
} from '../utils/module-declaration.js'
import { rankOperationTerms } from '../utils/operation-search.js'

/** 当前会话的规范包目录。 */
export interface SystemCatalogApi {
  /** 授权与空间筛选后分页。 */
  list(sessionId: string, query: SystemModuleQuery): SystemModulePage
  /** 先按会话授权收窄，再按操作相关度分页。 */
  search(sessionId: string, query: SystemOperationQuery): SystemOperationPage
  /** 读取包或指定成员的真实合同。 */
  describe(sessionId: string, input: SystemModuleDescribeInput): SystemModuleDescription
}

export class SystemCatalog implements SystemCatalogApi {
  private readonly indexes = new WeakMap<ModuleDescription, ScriptModuleIndex>()

  public constructor(private readonly host: ModulesHost) {}

  public list(sessionId: string, query: SystemModuleQuery): SystemModulePage {
    const available = this.available(sessionId)
    const byId = new Map(available.map((item) => [item.binding.moduleId, item]))
    const members = query.space === 'capability' ? [] : systemMembers((id) => byId.has(id))
    const system = {
      specifier: SystemPackageSpecifier,
      space: 'system' as const,
      summary: `系统能力：${members.map(([, id]) => byId.get(id)!.summary.split('\n', 1)[0]).join(' / ')}`,
      operations: members.flatMap(([name, id]) =>
        byId.get(id)!.operations.map((operation) => `${name}.${operation}`)
      ),
    }
    const capabilities = available
      .filter((item) => !isSystemMember(item.binding.moduleId))
      .map((item) => ({
        ...item,
        specifier: item.binding.moduleId,
        space: 'capability' as const,
      }))
    const keyword = query.query?.trim().toLowerCase()
    const cards = [...(isEmpty(members) ? [] : [system]), ...capabilities]
      .filter(
        (card) =>
          (!query.space || query.space === 'all' || card.space === query.space) &&
          (!keyword ||
            `${card.specifier} ${card.summary} ${card.operations.join(' ')}`
              .toLowerCase()
              .includes(keyword))
      )
      .sort((a, b) => a.specifier.localeCompare(b.specifier))
    // 分页越界按边界钳制，不拒绝：负偏移从头开始，页大小落在 1 到上限之间
    const offset = Math.max(0, Math.trunc(query.offset ?? 0))
    const limit = Math.min(
      Math.max(1, Math.trunc(query.limit ?? SystemCatalogLimits.page)),
      SystemCatalogLimits.maxPage
    )
    return {
      items: cards.slice(offset, offset + limit).map(
        (card): SystemModuleCard => ({
          ...card,
          ...(card.space === 'system'
            ? {
                exports: members.map(([name]) => name),
                contentRevision: this.systemRevision(members),
              }
            : this.moduleIndex(this.describeCapability(card.specifier))),
        })
      ),
      nextOffset: offset + limit < cards.length ? offset + limit : null,
    }
  }

  public search(sessionId: string, query: SystemOperationQuery): SystemOperationPage {
    const text = query.query.trim()
    const keyword = text.normalize('NFKC').toLowerCase()
    if (!keyword) throw new AppError('VALIDATION', '搜索操作需要非空关键词')
    const available = this.available(sessionId)
    const ids = new Set(available.map((item) => item.binding.moduleId))
    const members = new Map(systemMembers((id) => ids.has(id)).map(([member, id]) => [id, member]))
    const operations = available.flatMap((card) => {
      const id = card.binding.moduleId
      const member = members.get(id)
      if (!member && isSystemMember(id)) return []
      if ((query.space === 'system' && !member) || (query.space === 'capability' && member))
        return []
      const module = member ? SystemPackageSpecifier : id
      if (query.module !== undefined && module !== query.module) return []
      const moduleMatches = `${module} ${card.summary}`.toLowerCase().includes(keyword)
      const description = this.host.kernel().describe(id)
      return card.operations.map((name) => ({
        name,
        operation: member ? `${member}.${name}` : name,
        packageName: member ?? id.slice(id.indexOf(':') + 1),
        packageId: id,
        packageSummary: card.summary,
        module,
        moduleMatches,
        description,
        summary: description.operations[name].summary,
      }))
    })
    const scores = /^[a-z0-9_.:@/-]+$/u.test(keyword)
      ? []
      : rankOperationTerms(text.slice(0, SystemCatalogLimits.searchTermChars), operations)
    const matches: Array<{
      rank: number
      relevance: number
      item: SystemOperationMatch
      description: ModuleDescription
      name: string
    }> = []
    for (const [index, entry] of operations.entries()) {
      const { module, moduleMatches, description, name, operation, summary } = entry
      const { input, effects, allowedModes } = description.operations[name]
      const label = operation.toLowerCase()
      // 完整方法或导出名先于说明命中，避免按包检索时淹没精确结果。
      let rank: number
      let relevance = 0
      if (label === keyword) rank = 0
      else if (name.toLowerCase() === keyword) rank = 1
      else if (label.includes(keyword)) rank = 2
      else if (summary.toLowerCase().includes(keyword)) rank = 3
      else if (moduleMatches) rank = 4
      else {
        relevance = scores[index] ?? 0
        if (!relevance) continue
        rank = 5
      }
      const schema = input.$ref?.startsWith('#/definitions/')
        ? input.definitions?.[input.$ref.slice('#/definitions/'.length)]
        : input
      matches.push({
        rank,
        relevance,
        description,
        name,
        item: {
          module,
          operation,
          summary: summary.slice(0, SystemCatalogLimits.searchSummaryChars),
          effects,
          ...(allowedModes ? { allowedModes } : {}),
          ...(schema?.type === 'object' && !schema.anyOf && schema.required?.length
            ? { required: schema.required }
            : {}),
        },
      })
    }
    matches.sort(
      (a, b) =>
        a.rank - b.rank ||
        b.relevance - a.relevance ||
        a.item.module.localeCompare(b.item.module) ||
        a.item.operation.localeCompare(b.item.operation)
    )
    const offset = Math.max(0, Math.trunc(query.offset ?? 0))
    const limit = Math.min(
      SystemCatalogLimits.maxSearchPage,
      Math.max(1, Math.trunc(query.limit ?? SystemCatalogLimits.searchPage))
    )
    // 只解析本页精确命中。缓存绑定不可变声明，授权、排序和页预算始终由当前请求决定。
    let remaining: number = SystemCatalogLimits.searchPageInputChars
    const items = matches.slice(offset, offset + limit).map(({ rank, description, name, item }) => {
      if (rank !== 0 || !remaining) return item
      const inputGuide = moduleInputGuide(description, name)
      if (!inputGuide || inputGuide.length > remaining) return item
      remaining -= inputGuide.length
      return { ...item, inputGuide }
    })
    return {
      items,
      nextOffset: offset + limit < matches.length ? offset + limit : null,
    }
  }

  public describe(sessionId: string, input: SystemModuleDescribeInput): SystemModuleDescription {
    const { module, exports: selectedNames } = input
    if (
      selectedNames &&
      (selectedNames.length < 1 ||
        selectedNames.length > SystemCatalogLimits.maxExports ||
        selectedNames.some((name) => !name.trim()))
    )
      throw new AppError(
        'VALIDATION',
        `exports 必须包含 1 到 ${SystemCatalogLimits.maxExports} 个非空导出名`
      )
    const includeTemplate = input.template === true
    if (module !== SystemPackageSpecifier) {
      const full = this.describePublicCapability(sessionId, module)
      const description = selectModuleExports(full, selectedNames)
      // 外部接入的模块（MCP）没有用法示例，交回空字符串，模型不必为它另写分支
      const template = description.template ?? ''
      const index = this.moduleIndex(full)
      return {
        ...moduleMetadata(description),
        declarations: description.declarations,
        template: includeTemplate ? template : '',
        contentRevision: index.contentRevision,
        specifier: module,
        space: 'capability',
      }
    }
    const available = new Set(this.available(sessionId).map((item) => item.binding.moduleId))
    const members = systemMembers((id) => available.has(id))
    const requestedMembers = selectedNames?.map((name) => name.split('.', 1)[0]!)
    const selected = members.filter(
      ([name]) => isUndefined(requestedMembers) || requestedMembers.includes(name)
    )
    if (requestedMembers?.some((name) => !selected.some(([memberName]) => memberName === name)))
      throw new AppError('CAPABILITY_DENIED', '系统成员不存在或未授权')
    if (isEmpty(selected)) throw new AppError('CAPABILITY_DENIED', '系统成员不存在或未授权')
    const descriptions = Object.fromEntries(
      selected.map(([name, id]) => [
        name,
        selectModuleExports(
          this.host.kernel().describe(id),
          selectedNames?.includes(name)
            ? undefined
            : selectedNames
                ?.filter((qualified) => qualified.startsWith(`${name}.`))
                .map((qualified) => qualified.slice(name.length + 1))
        ),
      ])
    )
    const compiled = scriptPackageCompiler.compile(
      [{ specifier: SystemPackageSpecifier, exports: Object.fromEntries(selected) }],
      Object.values(descriptions).map((item) => ({
        namespace: item.binding.moduleId,
        declarations: item.declarations,
      }))
    )
    return {
      specifier: module,
      contentRevision: this.systemRevision(members),
      space: 'system',
      exports: Object.fromEntries(
        Object.entries(descriptions).map(([name, description]) => [
          name,
          moduleMetadata(description),
        ])
      ),
      declarations: compiled.granted.map((item) => item.declarations).join('\n'),
      template: !includeTemplate
        ? ''
        : selectedNames && selected.length === 1
          ? selectedNames.includes(selected[0]![0])
            ? (descriptions[selected[0]![0]]!.template ?? '')
            : ''
          : `// 当前成员：${selected.map(([name]) => name).join(', ')}\nimport {output} from 'velaros';\nimport * as system from 'velaros:system';\nasync function usage(){output(Object.keys(system));}`,
    }
  }

  /** 系统包内容身份由当前授权成员的真实声明与示例组成，不继承未授权成员。 */
  private systemRevision(members: ReadonlyArray<[string, string]>): string {
    return scriptOutputs.hash(
      members.map(([name, id]) => {
        const description = this.host.kernel().describe(id)
        return [name, this.moduleIndex(description).contentRevision]
      })
    )
  }

  /** 目录缓存只依赖 Kernel 的不可变描述对象；替换描述自然得到新原文版本。 */
  private moduleIndex(description: ModuleDescription): ScriptModuleIndex {
    const existing = this.indexes.get(description)
    if (existing) return existing
    const index = scriptPackageCompiler.index(
      description.declarations,
      description.binding.moduleId,
      description.template
    )
    this.indexes.set(description, index)
    return index
  }

  private describePublicCapability(sessionId: string, module: string): ModuleDescription {
    try {
      if (isSystemMember(module) || !this.host.allows(sessionId, module))
        throw new AppError('CAPABILITY_DENIED', '当前会话没有此能力')
      return this.describeCapability(module)
    } catch (error) {
      if (!(error instanceof AppError) || !['NOT_FOUND', 'CAPABILITY_DENIED'].includes(error.code))
        throw error
      const member = Object.entries(SystemMembers).find(
        ([name, ids]) => module === name || module === `velaros:${name}` || ids.includes(module)
      )
      if (!member) throw error
      const [name, ids] = member
      if (!this.available(sessionId).some((item) => ids.includes(item.binding.moduleId)))
        throw error
      const query = JSON.stringify({ module: SystemPackageSpecifier, exports: [name] })
      throw new AppError(
        error.code,
        `请用 modules.describe(${query}) 查看已授权的系统成员。`,
        error
      )
    }
  }

  private describeCapability(module: string): ModuleDescription {
    const description = this.host.kernel().describe(module)
    const exports = this.host.availableExports?.(module)
    return exports
      ? { ...selectModuleExports(description, exports), template: undefined }
      : description
  }

  private available(sessionId: string): ModuleCard[] {
    const items: ModuleCard[] = []
    let offset: Nullable<number> = 0
    while (!isNull(offset)) {
      const page = this.host.kernel().list({ offset })
      for (const item of page.items) {
        if (!this.host.allows(sessionId, item.binding.moduleId)) continue
        const exports = this.host.availableExports?.(item.binding.moduleId)
        items.push(
          exports
            ? { ...item, operations: item.operations.filter((name) => exports.includes(name)) }
            : item
        )
      }
      offset = page.nextOffset
    }
    return items
  }
}
