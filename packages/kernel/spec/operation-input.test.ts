import { expect, test } from 'bun:test'

import type { InvocationJournal, OperationDefinition } from '../src/contract/requires.js'
import { createOperationRuntime } from '../src/impl/runtime/OperationRuntime.js'
import type { InvocationRecord } from '../src/types/operations.js'

function fixture() {
  const records = new Map<string, InvocationRecord>()
  const journal: InvocationJournal = {
    claim: async (prepared) => {
      const prior = records.get(prepared.id)
      if (prior) return prior
      records.set(prepared.id, { phase: 'reserved', prepared })
      return null
    },
    prepare: async (prepared) => {
      records.set(prepared.id, { phase: 'prepared', prepared })
    },
    settle: async (receipt) => {
      records.set(receipt.invocation.id, {
        phase: 'settled',
        prepared: receipt.invocation,
        receipt,
      })
    },
    read: async (_sessionId, id) => records.get(id) ?? null,
  }
  const seen: unknown[] = []
  const run: OperationDefinition['run'] = (input) => {
    seen.push(input)
    return null
  }
  const runtime = createOperationRuntime({
    journal,
    modules: [
      {
        binding: { moduleId: 'test:input', instanceId: 'i', generation: 1, schemaRevision: '1' },
        summary: 'input fixture',
        operations: {
          list: {
            summary: 'list',
            input: { type: 'null' },
            output: { type: 'null' },
            effects: 'none',
            run,
          },
          ask: {
            summary: 'ask',
            input: {
              type: 'object',
              properties: { to: { type: 'string' }, task: { type: 'string' } },
              required: ['to', 'task'],
              additionalProperties: false,
            },
            output: { type: 'null' },
            effects: 'none',
            run,
          },
          maybe: {
            summary: 'maybe',
            input: {
              anyOf: [
                { type: 'null' },
                {
                  type: 'object',
                  properties: { query: { type: 'string' } },
                  required: [],
                  additionalProperties: false,
                },
              ],
            },
            output: { type: 'null' },
            effects: 'none',
            run,
          },
        },
      },
    ],
  })
  let id = 0
  const call = (operation: string, input: unknown) => ({
    id: `call-${++id}`,
    sessionId: 's',
    executionId: 'e',
    binding: runtime.bind('s', 'test:input'),
    operation,
    input,
  })
  return { runtime, call, seen }
}

test('parameterless operations accept null and empty-object input as null', async () => {
  const { runtime, call, seen } = fixture()
  try {
    // 省略的参数在调用端口已换成 null（toNullable），这里覆盖 JSON 边界上的两种写法。
    for (const input of [null, {}]) {
      const result = await runtime.invoke(call('list', input) as never)
      expect(result.outcome).toBe('succeeded')
    }
    expect(seen).toEqual([null, null])
  } finally {
    await runtime.dispose()
  }
})

test('parameterless operations still reject non-empty input and name the right call', async () => {
  const { runtime, call } = fixture()
  try {
    const result = await runtime.invoke(call('list', { x: 1 }) as never).catch((error) => error)
    const message = String(result?.error?.message ?? result?.message)
    expect(message).toContain('Invalid input for list: expected no arguments')
  } finally {
    await runtime.dispose()
  }
})

test('schema errors identify the failing field without restating the contract', async () => {
  const { runtime, call } = fixture()
  try {
    const result = await runtime.invoke(call('ask', {}) as never).catch((error) => error)
    const message = String(result?.error?.message ?? result?.message)
    expect(message).toContain('Invalid input for ask: missing required field to')
    expect(message).not.toContain('ask(')
  } finally {
    await runtime.dispose()
  }
})

test('operations that accept null or an object keep the empty object as an object', async () => {
  const { runtime, call, seen } = fixture()
  try {
    const result = await runtime.invoke(call('maybe', {}) as never)
    expect(result.outcome).toBe('succeeded')
    expect(seen).toEqual([{}])
  } finally {
    await runtime.dispose()
  }
})
