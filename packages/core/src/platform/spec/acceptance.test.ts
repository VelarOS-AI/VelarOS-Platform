/**
 * 平台约定的验收测试：每一条对应 spec/invariants.md 里的一个编号。
 * 这里只测对外承诺的行为，不测实现细节；实现细节的测试在 test/ 目录。
 */

import { describe, expect, test } from 'bun:test'

import { createPlatform, currentPlatform } from '../index'
import { velarosSharedResources } from '../shared-resources'

describe('跨平台兼容层', () => {
  test('INV-5 原生命令的文件名与参数逐项展示', () => {
    const command = { file: 'C:\\tool space\\tool.exe', args: ['', 'a\nb', '"quoted"'] }
    const description = String.raw`"C:\\tool space\\tool.exe" "" "a\nb" "\"quoted\""`
    for (const platform of ['linux', 'win32'] as const) {
      expect(createPlatform({ platform }).describeNativeCommand(command)).toBe(description)
    }
  })

  test('INV-2 在一台机器上按指定平台回答，不看当前进程', () => {
    const windows = createPlatform({
      platform: 'win32',
      env: { PATH: 'C:\\bin;D:\\tools', PATHEXT: '.EXE;.CMD' },
    })
    expect(windows.isWindows()).toBe(true)
    expect(windows.getPathEntries()).toEqual(['C:\\bin', 'D:\\tools'])
    expect(windows.buildExecutableCandidates('git')).toEqual(['git', 'git.EXE', 'git.CMD'])
    expect(
      windows.getShellCommandSpec('dir', { shellPath: 'C:\\Windows\\System32\\cmd.exe' })
    ).toMatchObject({ file: 'C:\\Windows\\System32\\cmd.exe', windowsVerbatimArguments: true })
    expect(windows.getProcessTreeKillCommandSpec(42, 'SIGKILL')).toEqual({
      file: 'taskkill',
      args: ['/PID', '42', '/T', '/F'],
    })

    const macOS = createPlatform({ platform: 'darwin', env: { SHELL: '/bin/zsh' } })
    expect(macOS.isMacOS()).toBe(true)
    expect(macOS.getShellCommandSpec('echo ready')).toEqual({
      file: '/bin/zsh',
      args: ['-lc', 'echo ready'],
    })
    expect(macOS.getProcessTreeKillCommandSpec(42, 'SIGKILL')).toBeNull()

    expect(currentPlatform.getPlatform()).toBe(process.platform)
  })

  test('INV-4 路径文本包含判断按平台规整，不越过根，相对路径和不完整的绝对路径判不在里面', () => {
    const linux = createPlatform({ platform: 'linux' })
    expect(linux.relativePathTextInside('/work/app/src/../lib/a.ts', '/work/app')).toBe('lib/a.ts')
    expect(linux.isPathTextInside('/work/app/../secret', '/work/app')).toBe(false)
    expect(linux.isPathTextInside('/etc\\..\\work\\app', '/work/app')).toBe(false)
    expect(linux.isPathTextInside('./work/app', '/work/app')).toBe(false)

    const windows = createPlatform({ platform: 'win32' })
    expect(windows.relativePathTextInside('c:\\WORK\\app\\a', 'C:/work/app')).toBe('a')
    expect(windows.isPathTextInside('C:work\\app', 'C:\\')).toBe(false)
    expect(windows.isPathTextInside('C:', 'C:\\')).toBe(false)
    expect(windows.isPathTextInside('C:\\work', 'C:')).toBe(false)
    expect(
      createPlatform({ platform: 'darwin' }).isPathTextInside('/Work/App', '/work/app', {
        caseSensitive: true,
      })
    ).toBe(false)
  })
})

describe('共享资源目录', () => {
  test('INV-3 覆盖变量整体接管共享数据根，资源与账号目录固定接在它下面', () => {
    const env = { VELAROS_SHARED_DATA_ROOT: '/portable/VelarOS' }
    expect(
      velarosSharedResources.dataRoot({ platform: 'darwin', env, homeDirectory: '/ignored' })
    ).toBe('/portable/VelarOS')
    expect(
      velarosSharedResources.resourcesRoot({ platform: 'linux', env, homeDirectory: '/ignored' })
    ).toBe('/portable/VelarOS/shared/resources')
    expect(
      velarosSharedResources.accountRoot({
        platform: 'win32',
        env: { VELAROS_SHARED_DATA_ROOT: 'D:\\portable\\VelarOS' },
        homeDirectory: 'C:\\ignored',
      })
    ).toBe('D:\\portable\\VelarOS\\shared\\account\\v1')
    expect(
      velarosSharedResources.dataRoot({
        platform: 'linux',
        env: {},
        homeDirectory: '/home/example',
      })
    ).toBe('/home/example/.local/share/VelarOS')
  })

  test('INV-3 拒绝依赖调用进程工作目录或当前盘符的覆盖路径', () => {
    expect(() =>
      velarosSharedResources.resourcesRoot({
        platform: 'linux',
        env: { VELAROS_SHARED_DATA_ROOT: './portable' },
      })
    ).toThrow(expect.objectContaining({ code: 'VALIDATION' }))
    expect(() =>
      velarosSharedResources.resourcesRoot({
        platform: 'win32',
        env: { VELAROS_SHARED_DATA_ROOT: '\\portable' },
      })
    ).toThrow(expect.objectContaining({ code: 'VALIDATION' }))
  })
})
