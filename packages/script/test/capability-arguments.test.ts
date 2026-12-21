import { expect, test } from 'bun:test'

import { diagnoseCapabilityCalls, diagnoseSyntax } from '../src/utils/compiler.js'

const capabilities = `declare module 'velaros:sessions' {
  export function list(): Promise<string[]>
  export function ask(input: SessionAskInput): Promise<string>
  interface SessionAskInput { to: string; task: string }
}`

const check = (source: string) =>
  diagnoseCapabilityCalls({ source, declarations: capabilities, capabilities }, false)

test('parameterless capability calls accept the lenient spellings shared with the runtime', () => {
  for (const call of ['list()', 'list({})', 'list(null)', 'list(undefined)'])
    expect(check(`import { list } from 'velaros:sessions'\nawait ${call}`)).toEqual([])
})

test('capability calls with the declared shape pass, including values the checker cannot see', () => {
  expect(
    check("import * as s from 'velaros:sessions'\nconst to = 'a'\nawait s.ask({ to, task: 'b' })")
  ).toEqual([])
  expect(check("import { ask } from 'velaros:sessions'\nawait ask(JSON.parse('{}'))")).toEqual([])
})

test('wrong capability arguments are rejected before execution with the right call', () => {
  const extra = check("import { list } from 'velaros:sessions'\nawait list({ x: 1 })")
  expect(extra).toHaveLength(1)
  expect(extra[0]!.message).toContain('list() 不需要参数：await list()')
  expect(extra[0]!.line).toBe(2)

  const missing = check("import { ask } from 'velaros:sessions'\nawait ask({})")
  expect(missing).toHaveLength(1)
  expect(missing[0]!.message).toContain('正确写法：ask(input: { to: string; task: string })')

  const unknown = check(
    "import { ask } from 'velaros:sessions'\nawait ask({ to: 'a', task: 'b', extra: 1 })"
  )
  expect(unknown.map((item) => item.code)).toEqual([2353])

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
  expect(native('const n=1; console.log(amtVP+n)')[0]?.message).toContain('未定义变量 amtVP')
  expect(native('console.log({missing})')[0]?.message).toContain('未定义变量 missing')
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
    expect(result[0]?.message).toContain('正确写法：ask')
  }
  expect(check(start + "const input={to:'a', task:'b'};dispatch(input)")).toEqual([])
})
