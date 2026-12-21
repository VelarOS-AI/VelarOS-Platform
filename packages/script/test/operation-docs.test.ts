import { expect, test } from 'bun:test'
import ts from 'typescript'

import { scriptPackageCompiler } from '../src/impl/ScriptPackageCompiler'
import { createModuleExportSlicer } from '../src/utils/compiler'
import { nodeCapabilityDocumentation } from '../src/utils/node-client'

test('单操作文档保留注释和递归类型闭包，隔离其他操作与示例参数', () => {
  const source = `/** 所有操作共享当前授权队列。 */
  declare module 'velaros:queue' {
    /** 读取当前队列。 */ export function list(): Promise<Item[]>;
    /** 写入队列。 */ export function save(input: Save): Promise<void>;
    interface Item { child?: Item; status: Status; }
    type Status = 'waiting' | 'done';
    interface Save { secret: string; }
  }`
  const { declarations, operationDocs: docs } = nodeCapabilityDocumentation(
    source,
    'velaros:queue',
    ['list', 'save']
  )
  expect(declarations).toContain('function list')
  expect(declarations).toContain('function save')
  expect(docs.list).toContain('import * as capability from "velaros:queue";')
  expect(docs.list).toContain('读取当前队列')
  expect(docs.list).toContain('interface Item')
  expect(docs.list).toContain('type Status')
  expect(docs.list).toContain('capability["list"]()')
  expect(docs.list).not.toContain('interface Save')
  expect(docs.list).not.toContain('function save')
  expect(docs.save).toContain('interface Save')
  expect(docs.save).not.toContain('interface Item')
  expect(docs.save).toContain('所有操作共享当前授权队列')
  const file = ts.createSourceFile('list.d.ts', docs.list!, ts.ScriptTarget.Latest, true)
  expect(file.statements.some((statement) => ts.isFunctionDeclaration(statement))).toBe(true)
})

test('批量切片的类型闭包互不污染，空选择和缺失操作仍明确返回', () => {
  const source = `/** 本模块规则。 */
  declare module 'velaros:queue' {
    export function read(): Promise<Item>;
    export function write(input: Change): Promise<void>;
    export function write(input: Change, retry: number): Promise<void>;
    interface Item { nested?: Item; state: State; }
    type State = 'open' | 'closed';
    interface Change { text: string; }
  }`
  const slice = createModuleExportSlicer(source, 'velaros:queue')
  const read = slice(['read'])
  const write = slice(['write'])
  expect(read.declarations).toContain('interface Item')
  expect(read.declarations).not.toContain('interface Change')
  expect(write.declarations).toContain('retry: number')
  expect(write.declarations).toContain('interface Change')
  expect(write.declarations).not.toContain('interface Item')
  expect(slice(['read'])).toEqual(read)
  expect(slice([])).toEqual({ declarations: null, exports: ['read', 'write'], missing: [] })
  expect(slice(['absent'])).toEqual({
    declarations: null,
    exports: ['read', 'write'],
    missing: ['absent'],
  })
  const { operationDocs } = nodeCapabilityDocumentation(source, 'velaros:queue', ['read', 'absent'])
  expect(Object.keys(operationDocs)).toEqual(['read'])
})

test('定向参数指南保留重载、共同规则和递归参数，不展开返回类型或旁支', () => {
  const source = `/** 先核对权限。 */
 declare module 'demo' {
   export function read(input: Query): Promise<Result>
   export function read(input: string): Promise<Result>
   export function clear(): void
   /** 参数须给定位方式。 */
   interface Query extends Point { next?: Query }
   type Point = {x: number}
   interface Result { items: Query[] }
 }`
  const guide = scriptPackageCompiler.inputGuide(source, 'demo', 'read', 2400)!
  const parameters = scriptPackageCompiler.inputGuide(source, 'demo', 'read', 2400, 'parameters')!
  expect(parameters).toContain('参数须给定位方式')
  expect(parameters).toContain('input: string')
  expect(parameters).not.toContain('declare module')
  expect(parameters).not.toContain('interface Result')
  expect(guide).toContain('先核对权限')
  expect(guide).toContain('参数须给定位方式')
  expect(guide).toContain('type Point')
  expect(guide).toContain('input: string')
  expect(guide).not.toContain('interface Result')
  expect(guide).not.toContain('clear')
  expect(scriptPackageCompiler.inputGuide(source, 'demo', 'absent', 2400)).toBeNull()
  const large = source.replace('x: number', 'x: number /*' + 'x'.repeat(2000) + '*/')
  const brief = scriptPackageCompiler.inputGuide(large, 'demo', 'read', 400)!
  expect(brief.length).toBeLessThanOrEqual(400)
  expect(brief).toContain('参数须给定位方式')
  expect(brief).toContain('input: string')
  expect(brief).toContain('exports: Point')
  expect(brief).not.toContain('type Point')
  expect(scriptPackageCompiler.inputGuide(large, 'demo', 'read', 20)).toBeNull()
  expect(scriptPackageCompiler.sliceExports(source, 'demo', ['read']).declarations).toContain(
    'interface Result'
  )
})
