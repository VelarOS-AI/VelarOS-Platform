/** 五个操作的入参核对：类型挡不住的形状、范围与写法，都在做事之前拒绝，一步都不做。 */

import { describe, expect, test } from 'bun:test'

import type { ComputerOperationContext } from '../contract/requires'
import { ComputerInputLimits } from '../contract/constants'
import { computerOperations } from '../impl/ComputerOperations'
import { computerDesk, failureOf, SnapshotId } from '../spec/support'

describe('入参核对', () => {
  test('坐标要整数：小数、字符串、缺了都拒', async () => {
    const desk = computerDesk()
    for (const input of [
      { x: 1.5, y: 2, snapshotId: SnapshotId },
      { x: '10', y: 2, snapshotId: SnapshotId },
      { y: 2, snapshotId: SnapshotId },
    ]) {
      const failure = await failureOf(desk.call('click', input))
      expect(failure.code, JSON.stringify(input)).toBe('VALIDATION')
      expect(failure.message, JSON.stringify(input)).toContain('整数')
    }
    expect(desk.availabilityChecks()).toBe(0)
  })

  test('按截图的坐标不能为负，全局坐标可以', async () => {
    const desk = computerDesk()
    expect((await failureOf(desk.call('move', { x: -1, y: 2, snapshotId: SnapshotId }))).code).toBe(
      'VALIDATION'
    )
    expect(await desk.call('move', { x: -1, y: 2, coordinateSpace: 'global' })).toMatchObject({
      x: -1,
      y: 2,
      coordinateSpace: 'global',
    })
  })

  test('snapshotId 要原样用截图交回的：改过、拼出来的样子直接拒，不交给 helper', async () => {
    const desk = computerDesk()
    for (const snapshotId of ['short', 'has space inside', 'x'.repeat(200), 42]) {
      expect(
        (await failureOf(desk.call('click', { x: 1, y: 2, snapshotId }))).code,
        String(snapshotId)
      ).toBe('VALIDATION')
    }
    expect(desk.clicks).toEqual([])
  })

  test('screen 是主屏的安全别名：仍要 snapshotId，归一成 primary-display，不绕过全局坐标限制', async () => {
    const desk = computerDesk()
    const missing = await failureOf(desk.call('move', { x: 1, y: 2, coordinateSpace: 'screen' }))
    expect(missing.code).toBe('VALIDATION')
    expect(missing.message).toContain('snapshotId')
    expect(
      (
        await failureOf(
          desk.call('move', { x: -1, y: 2, snapshotId: SnapshotId, coordinateSpace: 'screen' })
        )
      ).code
    ).toBe('VALIDATION')
    expect(
      await desk.call('move', {
        x: 1,
        y: 2,
        snapshotId: SnapshotId,
        coordinateSpace: 'screen',
      })
    ).toMatchObject({ coordinateSpace: 'primary-display' })
    expect(desk.moves.at(-1)).toEqual({
      x: 1,
      y: 2,
      options: { coordinateSpace: 'primary-display', snapshotId: SnapshotId },
    })
    expect(
      await desk.call('click', {
        x: 4,
        y: 5,
        snapshotId: SnapshotId,
        coordinateSpace: 'screen',
      })
    ).toMatchObject({ coordinateSpace: 'primary-display' })
    expect(desk.clicks.at(-1)).toMatchObject({
      x: 4,
      y: 5,
      options: { coordinateSpace: 'primary-display', snapshotId: SnapshotId },
    })
  })

  test('不写 coordinateSpace 也不带 snapshotId 不会隐式变成全局坐标；全局坐标仍拒绝 snapshotId', async () => {
    const desk = computerDesk()
    for (const input of [
      { x: 1, y: 2 },
      { x: 1, y: 2, coordinateSpace: 'global', snapshotId: SnapshotId },
      { x: 1, y: 2, coordinateSpace: 'desktop' },
    ]) {
      const failure = await failureOf(desk.call('move', input))
      expect(failure.code, JSON.stringify(input)).toBe('VALIDATION')
    }
    expect(desk.availabilityChecks()).toBe(0)
    expect(desk.moves).toEqual([])
  })

  test('按键只认 left、right、middle；连击次数要 1 到上限的整数', async () => {
    const desk = computerDesk()
    expect(
      (await failureOf(desk.call('click', { x: 1, y: 2, snapshotId: SnapshotId, button: 'back' })))
        .code
    ).toBe('VALIDATION')
    expect(
      (await failureOf(desk.call('click', { x: 1, y: 2, snapshotId: SnapshotId, count: 0 }))).code
    ).toBe('VALIDATION')
    expect(
      await desk.call('click', { x: 1, y: 2, snapshotId: SnapshotId, button: 'right' })
    ).toMatchObject({ button: 'right', count: 1 })
  })

  test('输入的文字不能是空的；按键串不能是空白', async () => {
    const desk = computerDesk()
    expect((await failureOf(desk.call('typeText', { text: '' }))).code).toBe('VALIDATION')
    expect((await failureOf(desk.call('key', { keys: '   ' }))).code).toBe('VALIDATION')
    expect(await desk.call('typeText', { text: '中文 ok' })).toEqual({ typed: 5 })
    expect(await desk.call('key', { keys: 'cmd+shift+t' })).toEqual({
      pressed: ['cmd', 'shift', 't'],
    })
    expect(desk.typed).toEqual(['中文 ok'])
    expect(desk.pressed).toEqual(['cmd+shift+t'])
  })

  test('intervalMs 有界且是整数；慢速输入在做事之前校验全部字符', async () => {
    const desk = computerDesk()
    for (const intervalMs of [-1, 1.5, ComputerInputLimits.typeIntervalMs + 1, '100', true]) {
      const failure = await failureOf(desk.call('typeText', { text: 'abc', intervalMs }))
      expect(failure.code, String(intervalMs)).toBe('VALIDATION')
      expect(failure.message, String(intervalMs)).toContain('intervalMs')
    }
    for (const text of ['ab中', 'a\nb', 'é', '🙂']) {
      const failure = await failureOf(desk.call('typeText', { text, intervalMs: 1 }))
      expect(failure.code, JSON.stringify(text)).toBe('VALIDATION')
      expect(failure.message, JSON.stringify(text)).toContain('可打印 ASCII')
    }
    expect(desk.availabilityChecks()).toBe(0)
    expect(desk.typed).toEqual([])
    expect(desk.pressed).toEqual([])
  })

  test('intervalMs 大于 0 时逐字符走按键端口，普通输入仍走 typeText', async () => {
    const desk = computerDesk()
    expect(await desk.call('typeText', { text: 'aA 1+?', intervalMs: 1 })).toEqual({ typed: 6 })
    expect(desk.typed).toEqual([])
    expect(desk.pressed).toEqual(['a', 'shift+a', 'space', '1', 'shift+=', 'shift+/'])
    expect(await desk.call('typeText', { text: 'bulk', intervalMs: 0 })).toEqual({ typed: 4 })
    expect(await desk.call('typeText', { text: 'bulk2' })).toEqual({ typed: 5 })
    expect(desk.typed).toEqual(['bulk', 'bulk2'])
  })
})

test('screenshotWindow 保留窗口 processId，图片字节只交给交图通道', async () => {
  const attached: unknown[] = []
  const ctx = {
    abortSignal: new AbortController().signal,
    attachImage: (image: unknown) => attached.push(image),
    computer: {
      ensureAvailable: async () => ({ available: true, reason: 'available', detail: null }),
      screenshotWindow: async () => ({
        windowId: 'window_spec_01',
        processId: 4242,
        base64: Buffer.from('window-pixels').toString('base64'),
        format: 'jpeg',
        snapshotId: SnapshotId,
        width: 800,
        height: 600,
        displayWidth: 800,
        displayHeight: 600,
        displayId: 0,
        originX: 10,
        originY: 20,
        scaleFactor: 1,
      }),
    },
  } as unknown as ComputerOperationContext
  const snapshot = await computerOperations.screenshotWindow({ windowId: 'window_spec_01' }, ctx)
  expect(snapshot).toEqual({
    windowId: 'window_spec_01',
    processId: 4242,
    snapshotId: SnapshotId,
    width: 800,
    height: 600,
    displayWidth: 800,
    displayHeight: 600,
    displayId: 0,
    originX: 10,
    originY: 20,
    scaleFactor: 1,
  })
  expect(attached).toHaveLength(1)
  expect(attached[0]).toMatchObject({
    mediaType: 'image/jpeg',
    data: Buffer.from('window-pixels').toString('base64'),
  })
  expect(snapshot).not.toHaveProperty('base64')
})
