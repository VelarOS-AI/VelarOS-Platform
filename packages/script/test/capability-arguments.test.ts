import { expect, test } from 'bun:test'

import { diagnoseCapabilityCalls } from '../src/utils/compiler.js'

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
