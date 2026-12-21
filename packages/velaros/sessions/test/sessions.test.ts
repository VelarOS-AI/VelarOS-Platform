import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionTaskHistory } from '../index'
import { describe, expect, test } from 'bun:test'

import { SessionsErrorCodes } from '../contract/constants'
import { askRequest, tellRequest } from '../utils/input'

describe('现有会话输入', () => {
  test('目标去除首尾空白，正文保留完整字节', () => {
    expect(askRequest({ to: ' peer ', task: '\n  第一步\n  第二步\n' })).toStrictEqual({
      to: 'peer',
      task: '\n  第一步\n  第二步\n',
    })
    expect(tellRequest({ to: ' peer ', message: ' 注意 ' })).toStrictEqual({
      to: 'peer',
      message: ' 注意 ',
    })
  })

  test('已退役的工作区字段直接失败，不读取或创建目标', () => {
    for (const field of ['workspace', 'root', 'site']) {
      expect(() => askRequest({ to: 'peer', task: '核验', [field]: 'unused' })).toThrow(
        '只收 to、task'
      )
    }
    expect(() => askRequest({ task: '核验' })).toThrow('to 要是 list')
    expect(() => askRequest({})).toThrow('task 是空的')
    expect(() => tellRequest({})).toThrow('message 是空的')
    expect(() => askRequest({ to: 42, task: '核验' })).toThrow('to 要是字符串')
    expect(SessionsErrorCodes.targetMissing).toBe('SESSIONS_TARGET_MISSING')
  })
})

test('INV-13 最近三项跨重启可用，活动状态、意外中断和敏感内容分开处理', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'peer-history-'))
  try {
    const history = createSessionTaskHistory()
    for (const text of ['过期', '核对退款', 'token: PRIVATE'])
      await history.begin(dir, text)('completed')
    const source = '3ea76048-985e-41b6-b508-377b996af70d'
    const finish = history.begin(dir, '来自 ' + source + ' 核对权限', source)
    const before = await history.recent(dir)
    expect(before.map((task) => task.summary)).toEqual(['来自 … 核对权限', '…', '核对退款'])
    expect(before[0]!.status).toBe('running')
    expect((await createSessionTaskHistory().recent(dir))[0]!.status).toBe('interrupted')
    await finish('waiting')
    expect((await createSessionTaskHistory().recent(dir))[0]!.status).toBe('waiting')
    expect(before[0]!.status).toBe('running')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
