import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'

import { AppUpdater } from 'electron-updater'
import type { DownloadUpdateOptions } from 'electron-updater/out/AppUpdater.js'
import { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor.js'

import { isBoolean, isNumber, isPlainObject, isString } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { writeTextFileAtomicallySync } from '@velaros-ai/velaros/core/utils/FilePersistence'

import { updateFiles } from './WindowsUpdateStorage.js'

export interface WindowsUpdateTask {
  readonly schema: 1
  readonly jobId: string
  readonly appId: string
  readonly appDir: string
  readonly executable: string
  readonly userDataDir: string
  readonly helperDirectory: string
  readonly workRoot: string
  readonly archive: string
  readonly version: string
  readonly sha512: string
  readonly pid: number
  readonly restart: boolean
}

export async function createWindowsTask(
  options: { appId: string; executable: string; userDataDirectory: string },
  archive: string,
  version: string,
  sha512: string
): Promise<WindowsUpdateTask> {
  const jobId = randomUUID()
  // Windows can expose TEMP through an 8.3 alias; validate the physical helper path.
  const helperDirectory = join(
    await updateFiles.realpath(tmpdir()),
    `velaros-update-helper-${jobId}`
  )
  return {
    schema: 1,
    jobId,
    appId: options.appId,
    appDir: dirname(options.executable),
    executable: basename(options.executable),
    userDataDir: options.userDataDirectory,
    helperDirectory,
    workRoot: join(dirname(dirname(options.executable)), `.velaros-update-${jobId}`),
    archive,
    version,
    sha512,
    pid: process.pid,
    restart: false,
  }
}

export function isRunning(process: ChildProcess): boolean {
  return process.exitCode === null && process.signalCode === null
}

export function writeControl(
  task: Pick<WindowsUpdateTask, 'jobId' | 'helperDirectory'>,
  action: 'install' | 'cancel',
  restart: boolean
): void {
  writeTextFileAtomicallySync(
    join(task.helperDirectory, 'control.json'),
    JSON.stringify({ jobId: task.jobId, action, restart })
  )
}

export function startWindowsHelper(directory: string): ChildProcess {
  const windows = process.env.SystemRoot
  if (!windows || !isAbsolute(windows))
    throw new AppError('UNAVAILABLE', 'Windows update requires system PowerShell.')
  const system = join(windows, 'System32')
  // 发布下载完成前取得回执。助手持有父进程句柄，并在应用目录外等待退出。
  return spawn(
    join(system, 'conhost.exe'),
    [
      '--headless',
      join(system, 'WindowsPowerShell/v1.0/powershell.exe'),
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      join(directory, 'maintenance.ps1'),
      'watch',
      directory,
    ],
    { cwd: directory, detached: true, windowsHide: true, stdio: 'ignore' }
  )
}

export function observerReady(value: unknown, jobId: string): value is { workerPid: number } {
  return (
    isPlainObject(value) &&
    value.jobId === jobId &&
    isNumber(value.workerPid) &&
    Number.isSafeInteger(value.workerPid) &&
    value.workerPid > 0
  )
}

type ReceiptIdentity = Pick<WindowsUpdateTask, 'jobId' | 'helperDirectory' | 'workRoot' | 'version'>

export interface WindowsUpdateReceipt extends ReceiptIdentity {
  readonly schema: 1
  readonly workerExited: boolean
  readonly helperPid?: number
  readonly success: boolean
  readonly cancelled: boolean
  readonly error: string
}

export function cancelledReceipt(task: ReceiptIdentity): WindowsUpdateReceipt {
  return {
    schema: 1,
    jobId: task.jobId,
    helperDirectory: task.helperDirectory,
    workRoot: task.workRoot,
    version: task.version,
    workerExited: true,
    success: false,
    cancelled: true,
    error: '',
  }
}

export function isUpdateReceipt(value: unknown): value is WindowsUpdateReceipt {
  return (
    isPlainObject(value) &&
    value.schema === 1 &&
    isString(value.jobId) &&
    /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(value.jobId) &&
    isString(value.helperDirectory) &&
    isAbsolute(value.helperDirectory) &&
    basename(value.helperDirectory) === 'velaros-update-helper-' + value.jobId &&
    isString(value.workRoot) &&
    isAbsolute(value.workRoot) &&
    basename(value.workRoot) === '.velaros-update-' + value.jobId &&
    isString(value.version) &&
    /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(value.version) &&
    isBoolean(value.workerExited) &&
    isBoolean(value.success) &&
    isBoolean(value.cancelled) &&
    !(value.success && value.cancelled) &&
    isString(value.error) &&
    (value.helperPid === undefined ||
      (isNumber(value.helperPid) && Number.isSafeInteger(value.helperPid) && value.helperPid > 0))
  )
}

export abstract class WindowsZipUpdater extends AppUpdater {
  protected abstract prepareArchive(archive: string, version: string, sha512: string): Promise<void>

  readonly #executor = new ElectronHttpExecutor((auth, callback) =>
    this.emit('login', auth, callback)
  )
  protected override async doDownloadUpdate(options: DownloadUpdateOptions): Promise<string[]> {
    const { provider, info } = options.updateInfoAndProvider
    const fileInfo = provider
      .resolveFiles(info)
      .find((file) => file.url.pathname.toLowerCase().endsWith('.zip'))
    if (!fileInfo || !fileInfo.info.sha512)
      throw new AppError('SECURITY', 'Windows update archive is missing.')
    return this.executeDownload({
      fileExtension: 'zip',
      fileInfo,
      downloadUpdateOptions: options,
      task: async (destination, downloadOptions) => {
        await this.#executor.download(fileInfo.url, destination, downloadOptions)
      },
      done: async (event) => {
        await this.prepareArchive(event.downloadedFile, info.version, fileInfo.info.sha512)
        this.dispatchUpdateDownloaded(event)
      },
    })
  }
}
