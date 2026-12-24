import { describe, expect, test } from 'bun:test'

import {
  normalizeOperationInput,
  operationUsage,
} from '../../src/utils/runtime/operation-schema.js'

const search = {
  type: 'object' as const,
  required: ['query'],
  additionalProperties: false,
  properties: {
    query: { type: 'string' as const },
    limit: { type: 'integer' as const },
    tags: { type: 'array' as const, items: { type: 'string' as const } },
    mode: { type: 'string' as const, enum: ['fast', 'deep'] },
  },
}

describe('normalizeOperationInput', () => {
  test('fills defaults for undefined object and parameterless input', () => {
    expect(normalizeOperationInput(search, undefined)).toEqual({})
    expect(normalizeOperationInput({ type: 'null' }, {})).toBeNull()
    expect(normalizeOperationInput({ type: 'null' }, undefined)).toBeNull()
  })

  test('accepts a direct value for single-required-field objects and drops unknown keys', () => {
    expect(normalizeOperationInput(search, 'hello')).toEqual({ query: 'hello' })
    expect(
      normalizeOperationInput(search, { query: 'hello', extra: true, limit: '5', mode: 'DEEP' })
    ).toEqual({ query: 'hello', limit: 5, mode: 'deep' })
  })

  test('wraps single array items and normalizes scalar shapes', () => {
    const list = {
      type: 'object' as const,
      properties: { tags: { type: 'array' as const, items: { type: 'string' as const } } },
    }
    expect(normalizeOperationInput(list, { tags: 'one' })).toEqual({ tags: ['one'] })
    expect(normalizeOperationInput({ type: 'number' }, '3.5')).toBe(3.5)
    expect(normalizeOperationInput({ type: 'boolean' }, 'true')).toBe(true)
    expect(normalizeOperationInput({ type: 'string' }, 42)).toBe('42')
  })

  test('keeps ambiguous input untouched for schema error reporting', () => {
    expect(normalizeOperationInput(search, { wrong: 'x' })).toEqual({})
  })
})

describe('operationUsage', () => {
  test('describes required fields using the declared schema', () => {
    const usage = operationUsage('search', search)
    expect(usage).toContain('正确写法：search(input:')
    expect(usage).toContain('"query": string')
  })

  test('does not present an empty array as a valid commit argument', () => {
    const usage = operationUsage('commit', {
      type: 'object',
      required: ['changes'],
      properties: { changes: { type: 'array', items: { type: 'object' } } },
    })
    expect(usage).toContain('"changes": Array<')
    expect(usage).not.toContain('await commit(')
  })

  test('explains parameterless operations without an example call', () => {
    expect(operationUsage('list', { type: 'null' })).toBe('list() 不需要参数：await list()')
  })
})
