/**
 * @test-meta
 * title: 心跳帧重试判定
 * summary: 服务商把心跳帧当成补全响应时按瞬时故障重试，永久错误仍然不重试。
 * area: package
 */
import assert from 'node:assert/strict'

import { test } from 'bun:test'

import { planProviderRetry } from '../src/utils/retry'

const heartbeatError = new Error(
  'Type validation failed: Value: {"type":"ping"}. Error message: [ { "code": "invalid_union", "errors": [ [ { "expected": "array", "code": "invalid_type", "path": [ "choices" ] } ], [ { "expected": "object", "code": "invalid_type", "path": [ "error" ] } ] ], "path": [], "message": "Invalid input" } ]'
)

test('a provider heartbeat frame is retried as a transient failure', () => {
  const decision = planProviderRetry(heartbeatError, { retryIndex: 1 })
  assert.ok(decision, 'heartbeat payload must be retryable')
  assert.equal(decision.kind, 'network')
  assert.match(decision.message, /心跳帧/u)
})

test('a heartbeat frame inside a response body is classified the same way', () => {
  const error = Object.assign(new Error('Invalid input'), {
    responseBody: '{"type":"ping"}',
    cause: new Error('expected array at choices or object at error (invalid_union)'),
  })
  const decision = planProviderRetry(error, { retryIndex: 2 })
  assert.ok(decision)
  assert.equal(decision.kind, 'network')
})

test('a permanent rejection is still not retried', () => {
  assert.equal(planProviderRetry(new Error('Incorrect API key provided'), { retryIndex: 1 }), null)
  assert.equal(planProviderRetry(new Error('context length exceeded'), { retryIndex: 1 }), null)
})
