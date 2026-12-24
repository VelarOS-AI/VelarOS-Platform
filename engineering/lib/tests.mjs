#!/usr/bin/env node

import { spawn } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import path from 'node:path'

import { OwnedChildProcess } from './processLifecycle.mjs'

const maximumConcurrency = 4
// Windows 同时启动多组 Git/PTY 集成测试会争抢磁盘。

// 允许语言服务与进程夹具冷启动，单文件仍受总时限约束。
const testTimeoutMilliseconds = 15_000
const testFileTimeoutMilliseconds = 120_000
const testFilePattern = /\.test\.(?:ts|js|mjs|cjs)$/u

export async function discoverTestFiles(rootDirectory, pattern = testFilePattern) {
  const files = []

  async function visit(directory) {
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((left, right) => compareText(left.name, right.name))

    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name)
      if (entry.isDirectory()) await visit(entryPath)
      else if (entry.isFile() && pattern.test(entry.name)) files.push(entryPath)
    }
  }

  await visit(rootDirectory)
  return files
}

export async function runWithConcurrency(items, requestedConcurrency, execute) {
  const concurrency = Math.max(
    1,
    Math.min(maximumConcurrency, requestedConcurrency, items.length || 1)
  )
  if (!Number.isSafeInteger(concurrency)) throw new Error('Invalid concurrency')
  const results = new Array(items.length)
  let nextIndex = 0

  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex
      nextIndex += 1
      results[index] = await execute(items[index], index)
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()))
  return results
}

export function runTestFile({
  activeChildren,
  file,
  repositoryRoot,
  spawnChild = spawn,
  timeoutMs = testFileTimeoutMilliseconds,
}) {
  return new Promise((resolve) => {
    const startedAt = performance.now()
    const deadlineAt = Date.now() + timeoutMs
    const relativeFile = path.relative(repositoryRoot, file)
    const preload = path.join(repositoryRoot, 'scripts/test/setRepositoryCwd.mjs')
    // .test.mjs 是原生 Node 集成测试；更新器会把当前运行时复制为 node.exe。
    // 在 Bun 中运行会改变 worker 的 IPC、进程退出和文件锁行为。
    const nativeNode = file.endsWith('.test.mjs')
    const child = spawnChild(
      nativeNode ? process.execPath : 'bun',
      nativeNode
        ? ['--test', file]
        : ['test', `--timeout=${testTimeoutMilliseconds}`, '--preload', preload, file],
      {
        // Bun 1.3.13 loses piped child stdout when its initial cwd is this repository root.
        // Initialize one level above it, then let the preload restore the cwd expected by tests.
        cwd: nativeNode ? repositoryRoot : path.dirname(repositoryRoot),
        detached: process.platform !== 'win32',
        env: {
          ...process.env,
          FORCE_COLOR: '0',
          NO_COLOR: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    )
    const stdout = []
    const stderr = []
    const owner = new OwnedChildProcess(child, { deadlineAt, label: `test ${relativeFile}` })
    activeChildren.set(child, owner)
    child.stdout.on('data', (chunk) => stdout.push(Buffer.from(chunk)))
    child.stderr.on('data', (chunk) => stderr.push(Buffer.from(chunk)))
    void owner.done.then(({ record, timedOut, stopped, error }) => {
      if (record) activeChildren.delete(child)
      const capturedStdout = Buffer.concat(stdout).toString('utf8')
      const capturedStderr = Buffer.concat(stderr).toString('utf8')
      resolve({
        code: record?.code ?? null,
        durationMilliseconds: performance.now() - startedAt,
        file,
        ok: !!record && !timedOut && !stopped && !error && record.code === 0,
        signal: record?.signal ?? null,
        spawnError: error,
        stderr: timedOut
          ? `${capturedStderr}\nTest file exceeded its ${timeoutMs}ms budget: ${relativeFile}\n`
          : capturedStderr,
        stdout: capturedStdout,
        testCount: readTestCount(`${capturedStdout}\n${capturedStderr}`),
      })
    })
  })
}

function compareText(left, right) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function readTestCount(output) {
  const matches = [...output.matchAll(/Ran (\d+) tests? across \d+ files?/gu)]
  return Number(matches.at(-1)?.[1] ?? output.match(/^# tests (\d+)$/mu)?.[1] ?? 0)
}
