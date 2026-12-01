import { spawn } from 'node:child_process'
import { once } from 'node:events'

import { expect, spyOn, test } from 'bun:test'

import { nodeProcessControl } from '../src/process.js'

test('validates the PID, signals the POSIX group and recognises ESRCH', () => {
  const kill = spyOn(process, 'kill').mockReturnValueOnce(true)
  try {
    expect(nodeProcessControl.signalGroup(0, 'SIGTERM')).toBe(false)
    expect(kill).not.toHaveBeenCalled()
    expect(nodeProcessControl.signalGroup(12345, 'SIGTERM')).toBe(true)
    expect(kill).toHaveBeenLastCalledWith(-12345, 'SIGTERM')
    kill.mockImplementationOnce(() => {
      throw Object.assign(new Error('process group gone'), { code: 'ESRCH' })
    })
    expect(nodeProcessControl.signalGroup(12345, 'SIGTERM')).toBe(false)
  } finally {
    kill.mockRestore()
  }
})

test('INV-3 exit code or signal confirms exit, sending a signal alone does not', () => {
  const child = { exitCode: null, signalCode: null, killed: true }
  expect(nodeProcessControl.hasExited(child)).toBe(false)
  expect(nodeProcessControl.hasExited({ exitCode: 0 })).toBe(true)
  expect(nodeProcessControl.hasExited({ signalCode: 'SIGTERM' })).toBe(true)
})

test('INV-5 distinguishes process absence from permission and other probe failures', () => {
  const missing = Object.assign(new Error('process not found'), { code: 'ESRCH' })
  const denied = Object.assign(new Error('access denied'), { code: 'EPERM' })
  const unknown = Object.assign(new Error('probe failed'), { code: 'EIO' })
  const kill = spyOn(process, 'kill').mockReturnValueOnce(true)
  try {
    expect(nodeProcessControl.probePid(0)).toMatchObject({ status: 'unknown' })
    expect(kill).not.toHaveBeenCalled()
    expect(nodeProcessControl.probePid(12345)).toEqual({ status: 'present' })
    expect(kill).toHaveBeenLastCalledWith(12345, 0)
    for (const [failure, status] of [
      [missing, 'missing'],
      [denied, 'denied'],
      [unknown, 'unknown'],
    ] as const) {
      kill.mockImplementationOnce(() => {
        throw failure
      })
      expect(nodeProcessControl.probePid(12345)).toEqual(
        status === 'missing' ? { status } : { status, error: failure }
      )
    }
  } finally {
    kill.mockRestore()
  }
})

test('INV-3 a control command that stays active fails within its execution deadline', async () => {
  const value = await nodeProcessControl.runControlCommand(process.execPath, [
    '-e',
    'process.stdout.write("ready")',
  ])
  expect(value).toBe('ready')
  await expect(
    nodeProcessControl.runControlCommand(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      100
    )
  ).rejects.toThrow()
})

test.skipIf(process.platform !== 'win32')(
  'INV-3 Windows signals an owned process tree',
  async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    try {
      await once(child, 'spawn')
      const exited = once(child, 'exit')
      expect(await nodeProcessControl.signalTree(child.pid!, 'SIGKILL')).toBe(true)
      await exited
      expect(nodeProcessControl.hasExited(child)).toBe(true)
    } finally {
      if (!nodeProcessControl.hasExited(child)) child.kill()
    }
  }
)
