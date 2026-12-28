import { expect, test } from 'bun:test'

import { diagnoseCapabilityCalls, diagnoseSyntax } from '../src/utils/compiler.js'

const capabilities = `declare module 'velaros:sessions' {
  export function list(): Promise<string[]>
  export function ask(input: SessionAskInput): Promise<string>
  interface SessionAskInput { to: string; task: string }
}`

const check = (source: string) =>
  diagnoseCapabilityCalls({ source, declarations: capabilities, capabilities }, false)

test('native imports distinguish callable exports from declaration-only types', () => {
  const preflight = (source: string, typescript = false) =>
    diagnoseSyntax({ source, declarations: capabilities, nativeImports: true }, typescript)
  const result = preflight("import { SessionAskInput } from 'velaros:sessions'")
  expect(result).toMatchObject([{ code: 2305, message: expect.stringContaining('only as a type') }])
  expect(preflight("import type { SessionAskInput } from 'velaros:sessions'", true)).toEqual([])
  expect(preflight("import { ask, type SessionAskInput } from 'velaros:sessions'", true)).toEqual(
    []
  )
  expect(preflight("import api from 'velaros:sessions'")[0]?.message).toContain(
    "import * as api from 'velaros:sessions'"
  )
})

test('unknown capability imports point to the current directory and preserve the requested export name', () => {
  const source = "import { ask as dispatch } from 'velaros:session'"
  const preflight = (declarations: string) =>
    diagnoseSyntax({ source, declarations, nativeImports: true }, false)[0]?.message
  const ambiguous =
    capabilities + "\ndeclare module 'velaros:agents' { export function ask(): void }"
  expect(preflight(ambiguous)).toContain('VELAROS_HOST_DIR/index.json')
  expect(
    preflight(ambiguous + "\ndeclare module 'velaros:system' { export const modules: object }")
  ).toContain('modules.search({query: "ask"})')
})

test('native import repairs use authorized public exports and preserve the local binding', () => {
  const declarations = `
    declare module 'velaros' { export function output(value: unknown): void }
    declare module 'velaros:system' {
      export * as records from 'velaros:system-records'
      export * as modules from 'velaros:modules'
    }
    declare module 'velaros:system-records' { export function restore(): void }
    declare module 'velaros:modules' { export function search(): void }
    declare module 'feature:archive' { export function download(): void }
    declare module 'velaros:viewer' { export function open(): void; export function click(): void }
    declare module 'velaros:desk' { export function click(): void }
  `
  const missing = (source: string, granted = declarations) =>
    diagnoseSyntax({ source, declarations: granted, nativeImports: true }, false)[0]?.message
  expect(missing("import {records as r} from 'velaros'")).toContain(
    'import { records as r } from "velaros:system"'
  )
  expect(missing("import {restore} from 'velaros:records'")).toContain('records.restore')
  expect(missing("import {viewer as v} from 'velaros:viewer'")).toContain(
    'import * as v from "velaros:viewer"'
  )
  expect(missing("import {download as get} from 'velaros:program'")).toContain(
    'import { download as get } from "feature:archive"'
  )
  expect(missing("import {click} from 'velaros'")).not.toContain('import { click } from')
  expect(
    missing(
      "import {records} from 'velaros'",
      declarations.replace("export * as records from 'velaros:system-records'", '')
    )
  ).not.toContain('import { records } from')
})

test('import recovery includes bounded call signatures from the actual binding', () => {
  const declarations = `
    declare module 'velaros' { export function output(value: unknown): void }
    declare module 'velaros:system' {
      export * as records from 'velaros:system-records'
      export const modules: object
    }
    declare module 'velaros:system-records' {
      export function restore(input: {revision: number}): void
      export function restore(input: {name: string}): void
    }
    declare module 'feature:geo' {
      export const locate: (input: Coordinates) => void
      interface Coordinates { lat: number; lng: number; description?: string }
    }
    declare module 'velaros:labels' {
      export function read(input: { ids: string[] }): void
      export function unrelated(input: { privateOption: boolean }): void
    }
  `
  const message = (source: string, granted = declarations) =>
    diagnoseSyntax({ source, declarations: granted, nativeImports: true }, false)[0]?.message
  expect(message("import {locate as point} from 'velaros:map'; point({long: 2})")).toContain(
    'point(input: { lat: number; lng: number; description?: string })'
  )
  const overloads = message("import {records as r} from 'velaros'; r['restore']({})")
  expect(overloads).toContain('r.restore(input: {revision: number})')
  expect(overloads).toContain('r.restore(input: {name: string})')
  expect(message("import {restore as undo} from 'velaros:records'; undo({})")).toContain(
    'records.restore(input: {revision: number})'
  )
  const defaultImport = message("import l from 'velaros:labels'; l.read({})")
  expect(defaultImport).toContain('l.read(input: { ids: string[] })')
  expect(defaultImport).not.toContain('privateOption')
  expect(
    message("import {labels as l} from 'velaros:labels'; const key = 'read'; l[key]({})")
  ).not.toContain('Signatures:')
  expect(
    message("import {labels as l} from 'velaros:labels'; function nested(l) { l.read({}) }")
  ).not.toContain('Signatures:')
  expect(
    message(
      "import {locate as point} from 'velaros:map'; point({})",
      declarations +
        `
      declare module 'feature:survey' { export function locate(input: {map: string}): void }
    `
    )
  ).not.toContain('Signatures:')
  const manyFields = Array.from({ length: 60 }, (_, index) => `field${index}: string;`).join(' ')
  const compact = message(
    "import {locate as point} from 'velaros:map'; point({})",
    declarations.replace('lat: number; lng: number; description?: string', manyFields)
  )
  expect(compact).toContain('point(input: Coordinates)')
  expect(compact).toContain('modules.describe({"module":"feature:geo","exports":["locate"]})')
  expect(compact).not.toContain('field0')
})

test('parameterless capability calls accept the lenient spellings shared with the runtime', () => {
  for (const call of ['list()', 'list({})', 'list(null)', 'list(undefined)'])
    expect(check(`import { list } from 'velaros:sessions'\nawait ${call}`)).toEqual([])
})

test('argument errors carry only provably missing nested fields from the authorized declaration', () => {
  const declarations = `
    declare module 'feature:records' {
      export function collect(input: Input): void
      interface Input {
        rows: readonly Row[]
        settings?: { region: string }
        target?: { id: string; preset: string } | { id: string; path: string }
      }
      interface Row { path: string; key: string; purpose: string }
    }
  `
  const wrongImport = (argument: string) =>
    diagnoseSyntax(
      {
        source: `import {collect as take} from 'velaros:archive';take(${argument})`,
        declarations,
        nativeImports: true,
      },
      false
    )[0]?.message
  expect(wrongImport("{rows:[{path:'a'}], target:{}}")).toContain(
    'Missing required nested fields: rows[0].key, rows[0].purpose, target.id'
  )
  expect(wrongImport("{rows:[{path:'a'}], target:{}}")).not.toMatch(
    /settings\.region|target\.preset|target\.path/
  )
  expect(wrongImport('{rows:[{...fromInput}], settings:fromInput}')).not.toContain(
    'Missing required nested'
  )
  expect(wrongImport("{rows:[{path:'a',key:'x',purpose:'read'}]}")).not.toContain(
    'Missing required nested'
  )
  const calls = diagnoseCapabilityCalls(
    {
      source:
        "import {collect} from 'feature:records';collect({rows:[{path:'one', key:'x', extra:true}, {path:'two'}]})",
      declarations,
      capabilities: declarations,
    },
    false
  )
  expect(calls[0]?.message).toContain('rows[0].purpose, rows[1].key, rows[1].purpose')
})

test('capability calls with the declared shape pass, including values the checker cannot see', () => {
  expect(
    check("import * as s from 'velaros:sessions'\nconst to = 'a'\nawait s.ask({ to, task: 'b' })")
  ).toEqual([])
  expect(check("import { ask } from 'velaros:sessions'\nawait ask(JSON.parse('{}'))")).toEqual([])
})

test('wrong capability arguments are rejected before execution without redundant signatures', () => {
  const extra = check("import { list } from 'velaros:sessions'\nawait list({ x: 1 })")
  expect(extra).toHaveLength(1)
  expect(extra[0]!.message).toContain('Expected 0 arguments')
  expect(extra[0]!.line).toBe(2)

  const missing = check("import { ask } from 'velaros:sessions'\nawait ask({})")
  expect(missing).toHaveLength(1)
  expect(missing[0]!.message).toContain('missing the following properties')

  const unknown = check(
    "import { ask } from 'velaros:sessions'\nawait ask({ to: 'a', task: 'b', extra: 1 })"
  )
  expect(unknown.map((item) => item.code)).toEqual([2353])
  expect(unknown[0]!.message).toContain("'extra' does not exist")
  expect(unknown[0]!.message.match(/SessionAskInput/g)).toHaveLength(1)
  expect(unknown[0]!.message).not.toMatch(/\p{Script=Han}/u)

  expect(
    check("import { ask } from 'velaros:sessions'\nawait ask()").map((item) => item.code)
  ).toEqual([2554])
})

test('ordinary JavaScript is not type-checked', () => {
  expect(check('function list(a) { return a }\nlist(1, 2, 3)\nconst xs = []\nxs.push(1)')).toEqual(
    []
  )
})

test('known capability namespaces reject invented operations without blocking shadowed or optional calls', () => {
  const start = "import * as s from 'velaros:sessions';"
  for (const code of [
    's.help({})',
    's["describe"]({})',
    'const api=s;await api.aks({})',
    "const api=await import('velaros:sessions');await api.missing()",
  ]) {
    const diagnostics = check(start + code)
    expect(diagnostics.length).toBe(1)
    expect(diagnostics[0]?.message).toContain('ask')
  }
  expect(check(start + 's.describe({})')[0]?.message).toContain('modules.describe')
  expect(check(start + 'function example(s){s.help()} s.help?.();')).toEqual([])
  expect(check(start + "const key=JSON.parse('null'); s[key]()")).toEqual([])
})

test('native JavaScript checks local references without guessing runtime object shapes', () => {
  const native = (source: string) =>
    diagnoseSyntax({ source, declarations: '', nativeImports: true }, false)
  expect(native('const n=1; console.log(amtVP+n)')[0]?.message).toContain(
    'Undefined variable amtVP'
  )
  expect(native('console.log({missing})')[0]?.message).toContain('Undefined variable missing')
  expect(native('const f=x=>x+1; {let n=2; console.log(f(n))}')).toEqual([])
  expect(
    native('console.log(typeof (maybe), process.platform, Buffer, globalThis.notKnown)')
  ).toEqual([])
  expect(native("import {readFile} from 'node:fs/promises'; await readFile('x')")).toEqual([])
  expect(native('const {x:y}={x:1}; const obj={foo:y}; console.log(obj.foo)')).toEqual([])
})

test('aliased operations flag invented fields in named inputs and literal type errors', () => {
  const start = "import {ask as dispatch} from 'velaros:sessions';"
  for (const call of [
    "dispatch({to: 1,task:'b'})",
    "dispatch('abc')",
    "const input={to:'a', task:'b', invented:true};dispatch(input)",
  ]) {
    const result = check(start + call)
    expect(result).toHaveLength(1)
    expect(result[0]?.message).not.toMatch(/[\p{Script=Han}]|ask\(input/u)
  }
  expect(check(start + "const input={to:'a', task:'b'};dispatch(input)")).toEqual([])
})
