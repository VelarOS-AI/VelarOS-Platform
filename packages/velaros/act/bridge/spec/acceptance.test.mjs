import assert from 'node:assert/strict'
import test from 'node:test'

import { ScriptActBridge } from '../../../dist/act/bridge/contracts.js'
import {
  createExternalModelDriver,
  scriptActBridgeProtocol,
} from '../../../dist/act/bridge/index.js'

const request = {
  instructions: 'instructions',
  materials: [],
  response: { type: 'text' },
  mode: 'work',
  outputTokens: 100,
}
function driver(send, options = {}) {
  let sequence = 0
  return createExternalModelDriver({
    id: 'web',
    limits: { contextTokens: 10000, inputTokens: 9000, outputTokens: 1000 },
    createId: () => String(++sequence),
    send,
    cancel: async () => {},
    ...options,
  })
}

test('INV-1 取消后的回复与错误租约不能执行', async () => {
  let sent
  const model = driver(async (value) => {
    sent = value
  })
  const controller = new AbortController()
  const turn = Array.fromAsync(model.stream(request, controller.signal))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    model.deliver({
      type: 'finished',
      requestId: sent.requestId,
      lease: 'wrong',
      text: 'wrong',
      reason: 'stop',
      evidence: 'done',
    }),
    false
  )
  controller.abort()
  assert.equal(
    model.deliver({
      type: 'finished',
      requestId: sent.requestId,
      lease: sent.lease,
      text: 'late',
      reason: 'stop',
      evidence: 'done',
    }),
    false
  )
  await assert.rejects(turn)
})

test('INV-1 超时撤销请求并通知宿主，迟到回复不会恢复租约', async () => {
  let sent
  const cancelled = []
  const model = driver(
    async (value) => {
      sent = value
    },
    {
      timeoutMs: 5,
      cancel: async (...identity) => {
        cancelled.push(identity)
      },
    }
  )
  await assert.rejects(Array.fromAsync(model.stream(request, new AbortController().signal)), {
    name: 'TimeoutError',
  })
  assert.deepEqual(cancelled, [[sent.requestId, sent.lease]])
  assert.equal(
    model.deliver({
      type: 'finished',
      requestId: sent.requestId,
      lease: sent.lease,
      text: 'late',
      reason: 'stop',
      evidence: 'done',
    }),
    false
  )
  model.close()
})

test('INV-1 请求发送与撤销都失败时保留两个原始错误', async () => {
  const primary = new Error('send failed')
  const cleanup = new Error('cancel failed')
  const model = driver(
    async () => {
      throw primary
    },
    {
      cancel: async () => {
        throw cleanup
      },
    }
  )
  await assert.rejects(
    Array.fromAsync(model.stream(request, new AbortController().signal)),
    (error) => {
      assert.equal(error.code, 'UNAVAILABLE')
      assert.equal(error.errors[0], primary)
      assert.equal(error.errors[1], cleanup)
      return true
    }
  )
})

test('INV-2 协议失败不会被撤销失败覆盖', async () => {
  const cleanup = new Error('cancel failed')
  const model = driver(
    async (value) =>
      model.deliver({
        type: 'finished',
        requestId: value.requestId,
        lease: value.lease,
        text: 'unverified',
        reason: 'stop',
        evidence: '',
      }),
    {
      cancel: async () => {
        throw cleanup
      },
    }
  )
  await assert.rejects(
    Array.fromAsync(model.stream(request, new AbortController().signal)),
    (error) => {
      assert.equal(error.errors[0].code, 'PROTOCOL')
      assert.equal(error.errors[1], cleanup)
      return true
    }
  )
})

test('INV-1 单个请求错误或完成后的撤销错误保持原对象', async () => {
  const primary = new Error('send failed')
  const failed = driver(async () => {
    throw primary
  })
  await assert.rejects(
    Array.fromAsync(failed.stream(request, new AbortController().signal)),
    (error) => error === primary
  )
  const cleanup = new Error('cancel failed')
  const model = driver(
    async (value) =>
      model.deliver({
        type: 'finished',
        requestId: value.requestId,
        lease: value.lease,
        text: 'raw',
        reason: 'stop',
        evidence: 'provider.done',
      }),
    {
      cancel: async () => {
        throw cleanup
      },
    }
  )
  const stream = model.stream(request, new AbortController().signal)[Symbol.asyncIterator]()
  assert.deepEqual((await stream.next()).value, { type: 'text', text: 'raw' })
  assert.deepEqual((await stream.next()).value, { type: 'finish', reason: 'stop' })
  await assert.rejects(stream.next(), (error) => error === cleanup)
})

test('INV-1 消费者提前 return 仍撤销租约且拒绝迟到回复', async () => {
  let sent
  const cancelled = []
  const model = driver(
    async (value) => {
      sent = value
      model.deliver({
        type: 'finished',
        requestId: value.requestId,
        lease: value.lease,
        text: 'raw',
        reason: 'stop',
        evidence: 'provider.done',
      })
    },
    {
      cancel: async (...identity) => {
        cancelled.push(identity)
      },
    }
  )
  const stream = model.stream(request, new AbortController().signal)[Symbol.asyncIterator]()
  assert.deepEqual((await stream.next()).value, { type: 'text', text: 'raw' })
  await stream.return()
  assert.deepEqual(cancelled, [[sent.requestId, sent.lease]])
  assert.equal(
    model.deliver({
      type: 'finished',
      requestId: sent.requestId,
      lease: sent.lease,
      text: 'late',
      reason: 'stop',
      evidence: 'provider.done',
    }),
    false
  )
})

test('默认估算与发送使用同一正文和附件顺序', async () => {
  const input = {
    ...request,
    instructions: '查看先前与当前的图像',
    history: [
      {
        role: 'user',
        content: [{ type: 'image', image: 'data:image/png;base64,AQID', mediaType: 'image/png' }],
      },
    ],
    images: [{ type: 'image-data', data: 'BAUG', mediaType: 'image/jpeg', label: '当前图像' }],
  }
  let sent
  const model = driver(async (value) => {
    sent = value
    model.deliver({
      type: 'finished',
      requestId: value.requestId,
      lease: value.lease,
      text: '完成',
      reason: 'stop',
      evidence: 'done',
    })
  })

  const estimate = await model.estimate(input)
  await Array.fromAsync(model.stream(input, new AbortController().signal))
  const { messages } = JSON.parse(sent.prompt)
  const references = messages.flatMap(({ content }) =>
    Array.isArray(content) ? content.filter((part) => part.type === 'image') : []
  )
  assert.deepEqual(references, [
    { type: 'image', mediaType: 'image/png', attachment: 1 },
    { type: 'image', mediaType: 'image/jpeg', attachment: 2 },
  ])
  assert.deepEqual(
    sent.images.map(({ data }) => data),
    ['AQID', 'BAUG']
  )
  assert.equal(estimate.tokens, Buffer.byteLength(sent.prompt) + 2 * ScriptActBridge.imageTokens)
})

test('INV-3 信封严格核对身份、可选字段和对象载荷，保留载荷内容', () => {
  const envelope = {
    service: ScriptActBridge.service,
    version: ScriptActBridge.version,
    id: 'message',
    type: 'request',
    hostId: 'host',
    epoch: 'epoch',
    replyTo: 'parent',
    payload: { value: null, items: [false, 0, { text: '原文' }] },
  }
  assert.deepEqual(scriptActBridgeProtocol.parse(envelope), envelope)
  const required = { ...envelope }
  for (const key of ['hostId', 'epoch', 'replyTo']) delete required[key]
  assert.deepEqual(scriptActBridgeProtocol.parse(required), required)
  for (const value of [
    null,
    [],
    'message',
    { ...envelope, service: 'other' },
    { ...envelope, version: 2 },
    { ...envelope, extra: true },
    { ...envelope, payload: [] },
    { ...envelope, payload: null },
    { ...envelope, payload: undefined },
    ...['id', 'type', 'hostId', 'epoch', 'replyTo'].flatMap((key) =>
      ['', 'x'.repeat(129), 1, null].map((value) => ({ ...envelope, [key]: value }))
    ),
    ...['id', 'type'].map((key) => ({ ...envelope, [key]: undefined })),
  ])
    assert.throws(() => scriptActBridgeProtocol.parse(value), { code: 'PROTOCOL' })
})

test('INV-2 原文完整交付且 JSON 经过正式合同核对', async () => {
  let model
  model = driver(async (value) => {
    assert.ok(value.prompt.includes('instructions'))
    queueMicrotask(() =>
      model.deliver({
        type: 'finished',
        requestId: value.requestId,
        lease: value.lease,
        text: 'raw\ntext',
        reason: 'stop',
        evidence: 'provider.done',
      })
    )
  })
  assert.deepEqual(await Array.fromAsync(model.stream(request, new AbortController().signal)), [
    { type: 'text', text: 'raw\ntext' },
    { type: 'finish', reason: 'stop' },
  ])
  model.close()
  await assert.rejects(Array.fromAsync(model.stream(request, new AbortController().signal)))
  model = driver(async (value) =>
    model.deliver({
      type: 'finished',
      requestId: value.requestId,
      lease: value.lease,
      text: '{"ok":"bad"}',
      reason: 'stop',
      evidence: 'provider.done',
    })
  )
  await assert.rejects(
    Array.fromAsync(
      model.stream(
        {
          ...request,
          response: {
            type: 'json',
            name: 'Result',
            description: 'result',
            schema: {
              type: 'object',
              properties: { ok: { type: 'boolean' } },
              required: ['ok'],
              additionalProperties: false,
            },
          },
        },
        new AbortController().signal
      )
    )
  )
})
