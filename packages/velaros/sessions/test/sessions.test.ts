import { describe, expect, test } from 'bun:test'

import { SessionsErrorCodes } from '../contract/constants'
import { askRequest, tellRequest, briefTarget } from '../utils/input'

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

test('INV-13 只能以会话身份请求简报，不能传入路径', () => {
  expect(briefTarget({ to: ' demo ' })).toBe('demo')
  expect(() => briefTarget({ to: 'demo', path: '../other' })).toThrow()
})
