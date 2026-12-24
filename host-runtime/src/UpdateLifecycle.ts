import type {
  AppUpdater,
  CancellationToken,
  ProgressInfo,
  UpdateDownloadedEvent,
  UpdateInfo,
} from 'electron-updater'
import { gt, valid, prerelease } from 'semver'
import { Log, optionalWhen } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import type { Nullable } from './ConversationContracts.js'
import type { CoreUpdateReuseEntry } from './CoreUpdateReuse.js'
import { expectedUpdateFiles } from './UpdateFormats.js'
import { downloadReleaseArtifact } from './UpdateTransfer.js'
import type { UpdateDownloadCache } from './UpdateDownloadCache.js'
import { ReleaseUpdateEvents } from './ReleaseUpdateEvents.js'
import type { HostReleaseFeedServer, FeedOptions } from './HostReleaseFeedServer.js'
export type HostUpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'retrying'
  | 'verifying'
  | 'preparing'
  | 'paused'
  | 'downloaded'
  | 'restarting'
  | 'error'

export interface HostUpdateState<C extends string> {
  readonly updatePolicy?: 'optional' | 'required'
  readonly revision: number
  readonly phase: HostUpdatePhase
  readonly currentVersion: string
  readonly channel: C
  readonly targetVersion?: string
  readonly automaticDownloads: boolean
  readonly percent?: number
  readonly transferredBytes?: number
  readonly totalBytes?: number
  readonly bytesPerSecond?: number
  readonly retryAttempt?: number
  readonly preparationStep?: 'extracting' | 'checking-files'
  readonly error?: string
}

export interface HostUpdatePreparationProgress {
  readonly phase: 'verifying' | 'preparing'
  readonly percent: number
  readonly step?: 'extracting' | 'checking-files'
}

interface HostUpdaterEvents {
  'update-available': (info: UpdateInfo) => void
  'update-not-available': (info: UpdateInfo) => void
  'download-progress': (progress: ProgressInfo) => void
  'update-downloaded': (event: UpdateDownloadedEvent) => void
  error: (error: Error) => void
}

/** 更新服务只依赖配置、操作和事件；事件订阅不依赖 SDK 的链式返回值。 */
export interface HostUpdater
  extends Pick<
    AppUpdater,
    | 'autoDownload'
    | 'allowPrerelease'
    | 'autoInstallOnAppQuit'
    | 'autoRunAppAfterInstall'
    | 'disableDifferentialDownload'
    | 'logger'
    | 'checkForUpdates'
    | 'downloadUpdate'
    | 'quitAndInstall'
  > {
  cancelPreparedUpdate?(): Promise<void>
  subscribePreparationProgress?(
    listener: (progress: HostUpdatePreparationProgress) => void
  ): () => void
  setFeedURL(options: {
    provider: 'generic'
    url: string
    channel: 'latest'
    useMultipleRangeRequest: false
  }): void
  on<Event extends keyof HostUpdaterEvents>(event: Event, listener: HostUpdaterEvents[Event]): void
  removeListener<Event extends keyof HostUpdaterEvents>(
    event: Event,
    listener: HostUpdaterEvents[Event]
  ): void
}

type Artifact = Parameters<UpdateDownloadCache['download']>[0] & { format: string }
interface Release<T> {
  baseUrl: string
  catalog: { artifacts: readonly T[]; updatePolicy: 'optional' | 'required' }
}
interface CoreChoice {
  fileName: string
  reuse?: readonly CoreUpdateReuseEntry[]
  available(): Promise<boolean>
}
interface Preferences<C> {
  readonly channel: C
  readonly automaticDownloads: boolean
  setChannel?(channel: C): void
  setAutomaticDownloads?(enabled: boolean): void
}
interface UpdateOptions<C extends string, T extends Artifact, R extends Release<T>> {
  currentVersion: string
  isPackaged: boolean
  platform: NodeJS.Platform
  arch: string
  preferences: Preferences<C>
  updater: HostUpdater | (() => Promise<HostUpdater>)
  createCancellation: () => CancellationToken
  onMacInstallReady?: (listener: () => void) => () => void
  downloadCache?: UpdateDownloadCache
  isWifi?: () => Promise<boolean>
  openEvents?: (channel: C, signal: AbortSignal) => Promise<Response>
  loadRelease: (target: { channel: C; platform: NodeJS.Platform; arch: string }) => Promise<R>
  fetchArtifact: (release: R, artifact: T, init: RequestInit) => Promise<Response>
  createFeed: (release: R, ...options: FeedOptions<T>) => HostReleaseFeedServer<T>
  selectMetadata?: (
    bytes: Buffer,
    release: R,
    fullOnly: boolean
  ) => Promise<{ bytes: Buffer; core?: CoreChoice }>
  isCoreArtifact: (artifact: T) => boolean
  closedError?: () => Error
}

export class UpdateLifecycle<C extends string, T extends Artifact, R extends Release<T>> {
  readonly #log = Log.tag('UpdateLifecycle')
  readonly #listeners = new Set<(state: HostUpdateState<C>) => void>()
  #updater?: HostUpdater
  #removePreparationListener?: () => void
  #channelChangeTail: Promise<void> = Promise.resolve()
  #cancelPromise?: Promise<HostUpdateState<C>>
  #cancelledAutomaticVersion?: string
  #core?: CoreChoice
  #checkingFeed = false
  #nativeAttempt?: AbortSignal
  #unsubscribeMacInstallReady?: () => void
  get #channel() {
    return this.options.preferences.channel
  }
  private get updater(): HostUpdater {
    if (!this.#updater) throw new AppError('INVARIANT', 'Update installer not initialized')
    return this.#updater
  }
  #fullOnly = false
  #selectedArtifact?: T
  #replacementMode?: 'download' | 'paused'
  #installingCached = false
  #controller?: AbortController
  #cancellation?: CancellationToken
  #releases?: R
  readonly #cached = new Map<string, string>()
  #state: HostUpdateState<C>
  #feed: Nullable<HostReleaseFeedServer<T>> = null
  #checkPromise: Nullable<Promise<HostUpdateState<C>>> = null
  #downloadPromise: Nullable<Promise<HostUpdateState<C>>> = null
  #availableUpdatePolicy: 'optional' | 'required' = 'optional'
  readonly #events?: ReleaseUpdateEvents
  #probingWifi = false
  #disposed = false
  #disposePromise: Nullable<Promise<void>> = null
  #feedStartup: Nullable<Promise<Nullable<string>>> = null
  #feedClosing: Promise<void> = Promise.resolve()

  public constructor(private readonly options: UpdateOptions<C, T, R>) {
    if (options.openEvents)
      this.#events = new ReleaseUpdateEvents(
        (signal) => options.openEvents!(this.#channel, signal),
        () => this.#reconcileRelease(),
        (error) => this.#log.caught('update subscription failed', error)
      )
    this.#state = {
      revision: 0,
      phase: 'idle',
      channel: this.#channel,
      currentVersion: this.options.currentVersion,
      automaticDownloads: options.preferences.automaticDownloads,
    }
    if (typeof options.updater !== 'function') this.#configureUpdater(options.updater)
  }

  #configureUpdater(updater: HostUpdater) {
    this.#updater = updater
    this.updater.autoDownload = false
    this.updater.allowPrerelease = this.#channel !== 'stable'
    this.updater.autoInstallOnAppQuit = true
    this.updater.autoRunAppAfterInstall = true
    this.updater.disableDifferentialDownload = true
    this.updater.logger = {
      info: (message) => this.#log.info(String(message)),
      warn: (message) => this.#log.warn(String(message)),
      error: (message) => this.#log.error(String(message)),
      debug: (message) => this.#log.debug(String(message)),
    }
    this.updater.on('update-available', this.#handleUpdateAvailable)
    this.updater.on('update-not-available', this.#handleUpdateNotAvailable)
    this.updater.on('download-progress', this.#handleDownloadProgress)
    this.updater.on('update-downloaded', this.#handleUpdateDownloaded)
    this.updater.on('error', this.#handleUpdaterError)
    this.#removePreparationListener = updater.subscribePreparationProgress?.(
      this.#handlePreparationProgress
    )
  }

  public getState(): HostUpdateState<C> {
    return { ...this.#state }
  }

  public subscribe(listener: (state: HostUpdateState<C>) => void): () => void {
    if (this.#disposed) return () => undefined
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** 启动检查不阻塞首屏；未打包开发环境和不支持的平台保持静默。 */
  public start(): void {
    if (this.#disposed || !this.options.isPackaged || !expectedUpdateFiles(this.options.platform))
      return
    this.#events?.start()
  }

  public wake(): void {
    this.#tryAutomaticDownload()
  }

  public reconnect(): void {
    this.#events?.reconnect()
  }

  #canReplaceDownload(): boolean {
    return ['downloading', 'retrying', 'paused'].includes(this.#state.phase)
  }

  async #reconcileRelease(): Promise<void> {
    await this.#channelChangeTail
    await this.#cancelPromise
    await this.#checkPromise?.catch((error: unknown) => {
      this.#log.debug('Previous update check failed before release notification', { error })
    })
    if (this.#disposed) return
    if (this.#canReplaceDownload() && this.#state.targetVersion) {
      await this.#startCheck(this.#state.targetVersion)
    } else if (
      !this.#downloadPromise &&
      !['preparing', 'downloaded', 'restarting'].includes(this.#state.phase)
    ) {
      await this.checkForUpdates()
    }
  }

  public checkForUpdates(): Promise<HostUpdateState<C>> {
    this.#assertOpen()
    if (
      this.#downloadPromise ||
      this.#state.phase === 'downloading' ||
      this.#state.phase === 'paused' ||
      this.#state.phase === 'preparing' ||
      this.#state.phase === 'downloaded' ||
      this.#state.phase === 'restarting'
    ) {
      throw new AppError('CONFLICT', '更新正在下载或等待安装，不能重复检查。')
    }
    return this.#startCheck()
  }

  #startCheck(replacingVersion?: string): Promise<HostUpdateState<C>> {
    if (this.#checkPromise) return this.#checkPromise
    const operation = Promise.resolve()
      .then(() => this.#performUpdateCheck(replacingVersion))
      .finally(() => {
        if (this.#checkPromise === operation) this.#checkPromise = null
      })
    this.#checkPromise = operation
    return operation
  }

  public downloadUpdate(): Promise<HostUpdateState<C>> {
    this.#assertOpen()
    if (this.#cancelPromise) return this.#cancelPromise
    if (this.#downloadPromise) return this.#downloadPromise
    if (
      this.#state.phase !== 'available' &&
      this.#state.phase !== 'paused' &&
      !(this.#state.phase === 'error' && this.#state.targetVersion)
    ) {
      throw new AppError('CONFLICT', '当前没有可下载的更新。')
    }

    const targetVersion = this.#state.targetVersion
    if (!targetVersion) throw new AppError('CONFLICT', 'No update selected')
    this.#resetAttempt()
    this.#installingCached = false
    const controller = new AbortController()
    this.#controller = controller
    const cancellation = this.options.createCancellation()
    this.#cancellation = cancellation
    // 在状态通知前登记任务，订阅者重入时共享同一次下载。
    const operation = Promise.resolve()
      .then(async () => {
        if (this.#disposed) return this.getState()
        this.#setState({
          phase: 'downloading',
          currentVersion: this.options.currentVersion,
          targetVersion,
          updatePolicy: this.#state.updatePolicy,
          percent: this.#state.percent ?? 0,
          transferredBytes: this.#state.transferredBytes ?? 0,
        })
        if (this.#disposed) return this.getState()
        controller.signal.throwIfAborted()
        if (this.#core && !(await this.#canInstallCore()))
          await this.#selectFullRelease(controller.signal)
        if (!(await this.#prepareSelectedUpdate(cancellation, controller.signal))) {
          await this.#selectFullRelease(controller.signal)
          await this.#prepareSelectedUpdate(cancellation, controller.signal)
        }
        return this.getState()
      })
      .catch((error) => {
        this.#resetAttempt()
        if (controller.signal.aborted) {
          if (!this.#replacementMode && this.#state.phase !== 'downloaded')
            this.#setState({ ...this.#state, phase: 'paused', bytesPerSecond: 0 })
          return this.getState()
        }
        this.#setError(error, targetVersion)
        throw error
      })
      .finally(() => {
        if (this.#downloadPromise === operation) this.#downloadPromise = null
      })
    this.#downloadPromise = operation
    return operation
  }

  public async pauseUpdate(): Promise<HostUpdateState<C>> {
    this.#assertOpen()
    if (
      !this.#downloadPromise ||
      (this.#state.phase !== 'downloading' && this.#state.phase !== 'retrying')
    )
      return this.getState()
    this.pauseDownload()
    await this.#downloadPromise
    return this.getState()
  }

  /** 核心包在缓存后或原生准备途中失去种子时，由同一次下载切换到完整包。 */
  async #prepareSelectedUpdate(
    cancellation: CancellationToken,
    signal: AbortSignal
  ): Promise<boolean> {
    if (this.options.downloadCache && this.#releases) {
      if (!this.#selectedArtifact)
        throw new AppError('SECURITY', 'Update metadata does not select an admitted package.')
      await this.#cacheArtifact(this.#selectedArtifact, signal)
      signal.throwIfAborted()
      if (this.#core && !(await this.#canInstallCore())) return false
      signal.throwIfAborted()
      this.#installingCached = true
      this.#setState({ ...this.#state, phase: 'preparing', bytesPerSecond: 0 })
    }
    signal.throwIfAborted()
    try {
      this.#nativeAttempt = signal
      await this.updater.downloadUpdate(cancellation)
      signal.throwIfAborted()
      if (this.#nativeAttempt === signal)
        throw new AppError('PROTOCOL', 'Installer did not confirm the selected update')
      return true
    } catch (error) {
      signal.throwIfAborted()
      if (this.#core && !(await this.#canInstallCore())) return false
      throw error
    }
  }

  async #cacheArtifact(artifact: T, signal: AbortSignal): Promise<void> {
    const releases = this.#releases!
    const path = await downloadReleaseArtifact({
      cache: this.options.downloadCache!,
      artifact,
      fetchArtifact: (init) => this.options.fetchArtifact(releases, artifact, init),
      signal,
      progress: (progress) => {
        if (!signal.aborted) this.#progress(progress)
      },
      reuse: this.#core?.fileName === artifact.fileName ? this.#core.reuse : undefined,
      transition: (state) => {
        if (!signal.aborted) this.#setState({ ...this.#state, ...state })
      },
    })
    this.#cached.set(artifact.fileName, path)
  }

  public pauseDownload(): HostUpdateState<C> {
    if (this.#state.phase !== 'downloading' && this.#state.phase !== 'retrying')
      return this.getState()
    this.#controller?.abort()
    this.#cancellation?.cancel()
    this.#setState({
      ...this.#state,
      phase: 'paused',
      bytesPerSecond: 0,
    })
    return this.getState()
  }

  public async resumeDownload(): Promise<HostUpdateState<C>> {
    if (this.#state.phase !== 'paused') return this.getState()
    await this.#downloadPromise
    if (this.#state.phase !== 'paused' || this.#disposed || this.#cancelPromise)
      return this.getState()
    void this.downloadUpdate().catch((error) => {
      this.#log.caught('resumed update download failed', error)
    })
    await Promise.resolve()
    return this.getState()
  }

  public cancelDownload(): Promise<HostUpdateState<C>> {
    if (this.#cancelPromise) return this.#cancelPromise
    const operation = this.#cancelPausedDownload().finally(() => {
      this.#cancelPromise = undefined
    })
    this.#cancelPromise = operation
    return operation
  }

  async #cancelPausedDownload(): Promise<HostUpdateState<C>> {
    if (this.#state.phase !== 'paused') return this.getState()
    await this.#checkPromise?.catch((error: unknown) => {
      this.#log.debug('Update check failed before cancellation', { error })
    })
    if (this.#state.phase !== 'paused') return this.getState()
    const targetVersion = this.#state.targetVersion
    this.#cancelledAutomaticVersion = targetVersion
    this.#resetAttempt()
    this.#controller?.abort()
    this.#cancellation?.cancel()
    await this.#downloadPromise
    await this.#updater?.cancelPreparedUpdate?.()
    this.#cached.clear()
    await this.options.downloadCache?.clear()
    this.#setState({ phase: 'available', targetVersion })
    return this.getState()
  }

  protected setAutomaticDownloads(enabled: boolean): HostUpdateState<C> {
    this.#assertOpen()
    if (!this.options.preferences.setAutomaticDownloads)
      throw new AppError('CONFLICT', 'Automatic downloads are managed by the host')
    this.options.preferences.setAutomaticDownloads(enabled)
    this.#setState(this.#state)
    if (enabled) {
      this.#cancelledAutomaticVersion = undefined
      this.#tryAutomaticDownload()
    }
    return this.getState()
  }

  protected setChannel(channel: C): Promise<HostUpdateState<C>> {
    if (this.#disposed) return Promise.reject(new AppError('CLOSED', 'Update service is disposed.'))
    const operation = this.#channelChangeTail.then(() => this.#changeChannel(channel))
    // 调用者保留本次原错误；队尾只负责让后续通道选择继续进入。
    this.#channelChangeTail = operation.then(
      () => undefined,
      () => undefined
    )
    return operation
  }

  async #changeChannel(channel: C): Promise<HostUpdateState<C>> {
    this.#assertOpen()
    if (this.options.preferences.channel === channel) return this.getState()
    if (!this.options.preferences.setChannel || this.#state.phase === 'restarting')
      throw new AppError('CONFLICT', 'Update channel cannot be changed')
    if (this.#cancelPromise) {
      await this.#cancelPromise
      this.#assertOpen()
    }
    if (this.#checkPromise) {
      await this.#checkPromise.catch(() => undefined)
      this.#assertOpen()
    }
    this.#resetAttempt()
    this.#controller?.abort()
    this.#cancellation?.cancel()
    if (this.#downloadPromise) {
      await this.#downloadPromise.catch(() => undefined)
      this.#assertOpen()
    }
    await this.#updater?.cancelPreparedUpdate?.()
    this.#assertOpen()
    await this.#replaceFeed(null)
    this.#assertOpen()
    try {
      this.options.preferences.setChannel(channel)
    } catch (error) {
      this.#setState({ phase: 'idle' })
      throw error
    }
    if (this.#updater) this.#updater.allowPrerelease = channel !== 'stable'
    this.#cancelledAutomaticVersion = undefined
    this.#replacementMode = undefined
    this.#setState({ phase: 'idle' })
    this.reconnect()
    return this.checkForUpdates()
  }

  readonly #handlePreparationProgress = (progress: HostUpdatePreparationProgress): void => {
    if (
      this.#disposed ||
      !this.#nativeAttempt ||
      this.#nativeAttempt.aborted ||
      !['downloading', 'preparing', 'verifying'].includes(this.#state.phase)
    )
      return
    this.#setState({
      ...this.#state,
      phase: progress.phase,
      percent: Math.max(0, Math.min(100, progress.percent)),
      preparationStep: progress.step,
      bytesPerSecond: 0,
    })
  }

  public restartToUpdate(): void | Promise<void> {
    this.#assertOpen()
    if (this.#state.phase === 'restarting') return
    if (this.#state.phase !== 'downloaded') {
      throw new AppError('CONFLICT', '更新尚未下载完成。')
    }
    const downloaded = this.getState()
    // 在交接前广播状态，避免重复请求安装。
    this.#setState({ ...downloaded, phase: 'restarting' })
    if (this.#disposed) return
    if (this.#core) return this.#restartCore(downloaded)
    this.#handoff(downloaded)
  }

  #handoff(downloaded: HostUpdateState<C>): void {
    try {
      this.updater.quitAndInstall(true, true)
    } catch (error) {
      this.#setState(downloaded)
      throw error
    }
  }

  async #canInstallCore(): Promise<boolean> {
    try {
      return (await this.#core?.available()) ?? false
    } catch (error) {
      this.#log.caught('Core update prerequisites unavailable', error)
      return false
    }
  }

  #resetAttempt() {
    this.#nativeAttempt = undefined
    this.#unsubscribeMacInstallReady?.()
    this.#unsubscribeMacInstallReady = undefined
  }

  async #selectFullRelease(signal?: AbortSignal): Promise<void> {
    this.#resetAttempt()
    await this.updater.cancelPreparedUpdate?.()
    signal?.throwIfAborted()
    this.#assertOpen()
    this.#fullOnly = true
    this.#core = undefined
    this.#selectedArtifact = undefined
    this.#installingCached = false
    const release = this.#releases!
    const result = await this.#checkFeed(release)
    signal?.throwIfAborted()
    if (this.#disposed || !result?.isUpdateAvailable || !this.#selectedArtifact)
      throw new AppError('UNAVAILABLE', 'Complete update is unavailable')
  }

  async #restartCore(downloaded: HostUpdateState<C>): Promise<void> {
    if (await this.#canInstallCore()) {
      if (!this.#disposed) this.#handoff(downloaded)
      return
    }
    try {
      await this.#downloadPromise
      if (this.#disposed) return
      await this.#selectFullRelease()
      await this.downloadUpdate()
    } catch (error) {
      this.#setError(error, downloaded.targetVersion)
      throw error
    }
  }

  public dispose(): Promise<void> {
    if (this.#disposePromise) return this.#disposePromise
    this.#disposed = true
    this.#events?.dispose()
    this.#resetAttempt()
    this.#removePreparationListener?.()
    this.#controller?.abort()
    this.#cancellation?.cancel()
    // 关闭回执只等待本地 feed 收束；远端目录请求迟到时由关闭态拒绝继续初始化。
    this.#disposePromise = Promise.resolve().then(async () => {
      const closing = this.#replaceFeed(null)
      await Promise.allSettled(this.#feedStartup ? [this.#feedStartup] : [])
      await closing
      await this.#channelChangeTail
      await Promise.allSettled(this.#downloadPromise ? [this.#downloadPromise] : [])
      await this.#replaceFeed(null)
    })
    this.#updater?.removeListener('update-available', this.#handleUpdateAvailable)
    this.#updater?.removeListener('update-not-available', this.#handleUpdateNotAvailable)
    this.#updater?.removeListener('download-progress', this.#handleDownloadProgress)
    this.#updater?.removeListener('update-downloaded', this.#handleUpdateDownloaded)
    // electron-updater 仍可能为已发出的请求发出 error；在其回执结束前保留静默接收者。
    void Promise.allSettled([this.#checkPromise, this.#downloadPromise]).then(() => {
      this.#updater?.removeListener('error', this.#handleUpdaterError)
    })
    this.#listeners.clear()
    return this.#disposePromise
  }

  #assertOpen(): void {
    if (this.#disposed) {
      throw (
        this.options.closedError?.() ?? new AppError('UNAVAILABLE', 'Update service is disposed.')
      )
    }
  }

  async #beginReplacement(replacingVersion: string, artifacts: readonly T[]): Promise<boolean> {
    const version = artifacts[0]?.version
    // 目录返回期间可能已收齐字节并开始校验，此时要让原安装继续。
    if (
      this.#events?.hasPendingRelease ||
      (!this.#canReplaceDownload() && this.#state.phase !== 'error') ||
      this.#state.targetVersion !== replacingVersion ||
      !version ||
      !valid(version) ||
      !gt(version, replacingVersion) ||
      (this.#channel === 'stable' && prerelease(version)) ||
      !artifacts.some(
        (artifact) =>
          artifact.format.toLowerCase() === (this.options.platform === 'linux' ? 'appimage' : 'zip')
      )
    )
      return false
    this.#replacementMode =
      this.#state.phase === 'paused' || this.#controller?.signal.aborted ? 'paused' : 'download'
    const oldArtifact = this.#selectedArtifact
    this.#setState({ phase: 'checking', currentVersion: this.options.currentVersion })
    this.#controller?.abort()
    this.#cancellation?.cancel()
    await this.#downloadPromise
    if (this.#disposed) return false
    if (oldArtifact) await this.options.downloadCache?.discardPartial(oldArtifact)
    return !this.#disposed
  }

  async #performUpdateCheck(replacingVersion?: string): Promise<HostUpdateState<C>> {
    if (this.#disposed || !this.options.isPackaged || !expectedUpdateFiles(this.options.platform))
      return this.getState()
    if (!replacingVersion)
      this.#setState({ phase: 'checking', currentVersion: this.options.currentVersion })
    if (this.#disposed) return this.getState()

    try {
      const releases = await this.options.loadRelease({
        channel: this.#channel,
        platform: this.options.platform,
        arch: this.options.arch,
      })
      if (this.#disposed) return this.getState()
      if (
        replacingVersion &&
        !(await this.#beginReplacement(replacingVersion, releases.catalog.artifacts))
      )
        return this.getState()
      if (
        releases.catalog.artifacts.every(
          (artifact) => artifact.version === this.options.currentVersion
        )
      ) {
        await this.#replaceFeed(null)
        await this.options.downloadCache?.cleanInstalledArtifacts(releases.catalog.artifacts)
        this.#setState({ phase: 'idle', currentVersion: this.options.currentVersion })
        return this.getState()
      }
      if (!this.#updater && typeof this.options.updater === 'function') {
        const updater = await this.options.updater()
        if (this.#disposed)
          throw new AppError('CLOSED', 'Update service disposed while loading its installer.')
        this.#configureUpdater(updater)
      }
      this.#cached.clear()
      this.#selectedArtifact = undefined
      this.#releases = releases
      this.#availableUpdatePolicy = releases.catalog.updatePolicy

      this.#fullOnly = false
      this.#core = undefined
      const result = await this.#checkFeed(releases)
      if (this.#disposed) return this.getState()
      if (!result?.isUpdateAvailable) {
        this.#availableUpdatePolicy = 'optional'
        await this.#replaceFeed(null)
      }
      if (this.#replacementMode === 'download' && this.#state.phase === 'available') {
        void this.downloadUpdate().catch((error: unknown) => {
          this.#log.caught('replacement update download failed', error)
        })
      }
      return this.getState()
    } catch (error) {
      // 查询失败时保留还在工作的旧下载和 feed，订阅层负责重新连接。
      if (replacingVersion && !this.#replacementMode) throw error
      await this.#replaceFeed(null)
      if (this.#disposed && this.#updater) return this.getState()
      this.#setError(error)
      throw error
    } finally {
      if (this.#state.phase !== 'error') this.#replacementMode = undefined
    }
  }

  async #checkFeed(releases: R) {
    const url = await this.#startFeed(releases)
    if (!url || this.#disposed) return null
    this.updater.setFeedURL({
      provider: 'generic',
      url,
      channel: 'latest',
      useMultipleRangeRequest: false,
    })
    this.#checkingFeed = true
    try {
      return await this.updater.checkForUpdates()
    } finally {
      this.#checkingFeed = false
    }
  }

  async #startFeed(releases: R): Promise<Nullable<string>> {
    let metadata: Promise<Buffer> | undefined
    const select =
      this.options.selectMetadata && this.options.downloadCache
        ? (bytes: Buffer) =>
            (metadata ??= this.options.selectMetadata!(bytes, releases, this.#fullOnly).then(
              (choice) => {
                if (this.#feed === feed) this.#core = choice.core
                return choice.bytes
              }
            ))
        : undefined
    const feed = this.options.createFeed(
      releases,
      (artifact, range) => {
        const path = this.#cached.get(artifact.fileName)
        return path ? this.options.downloadCache!.stream(path, range) : null
      },
      select
    )
    // 先登记启动回执，再进入 listen；发布前与发布后均核对当前生命周期。
    const startup = Promise.resolve().then(async () => {
      if (this.#disposed) return null
      try {
        const url = await feed.listen()
        if (this.#disposed) {
          await this.#closeFeed(feed)
          return null
        }
        await this.#replaceFeed(feed)
        return this.#disposed ? null : url
      } catch (error) {
        if (this.#feed !== feed) await this.#closeFeed(feed)
        throw error
      }
    })
    this.#feedStartup = startup
    try {
      return await startup
    } finally {
      if (this.#feedStartup === startup) this.#feedStartup = null
    }
  }

  async #replaceFeed(next: Nullable<HostReleaseFeedServer<T>>): Promise<void> {
    const previous = this.#feed
    this.#feed = next
    if (previous && previous !== next) await this.#closeFeed(previous)
    else await this.#feedClosing
  }

  #closeFeed(feed: HostReleaseFeedServer<T>): Promise<void> {
    const closing = this.#feedClosing.then(() => feed.close())
    this.#feedClosing = closing.catch((error) => {
      this.#log.caught('update feed close failed', error)
    })
    return closing
  }

  readonly #handleUpdateAvailable = (info: UpdateInfo): void => {
    if (!this.#checkingFeed || this.#disposed) return
    if (
      !valid(info.version) ||
      !gt(info.version, this.options.currentVersion) ||
      (this.#channel === 'stable' && prerelease(info.version)) ||
      !this.#releases?.catalog.artifacts.some((item) => item.version === info.version)
    )
      throw new AppError('SECURITY', 'Update version does not match the approved release')
    this.#checkingFeed = false
    const format = expectedUpdateFiles(this.options.platform)?.packageFormat
    const names = new Set((info.files ?? []).map((file) => artifactName(file.url)))
    this.#selectedArtifact = this.#releases?.catalog.artifacts.find(
      (artifact) =>
        (this.#core
          ? artifact.fileName === this.#core.fileName
          : !this.options.isCoreArtifact(artifact)) &&
        names.has(artifact.fileName) &&
        artifact.format.toLowerCase() === format &&
        artifact.version === info.version
    )
    // 核心包只允许在显式安装交接前再次核验。Mac 的 Squirrel 也须延迟到该时刻。
    this.updater.autoInstallOnAppQuit = !this.#core && !this.#fullOnly
    if ((this.#core || this.#replacementMode) && !this.#selectedArtifact)
      throw new AppError('SECURITY', 'Replacement metadata does not select the admitted package.')
    this.#setState({
      phase: this.#replacementMode === 'paused' ? 'paused' : 'available',
      currentVersion: this.options.currentVersion,
      targetVersion: info.version,
      updatePolicy: this.#availableUpdatePolicy,
    })
    if (!this.#replacementMode && !this.#fullOnly) this.#tryAutomaticDownload()
  }

  #tryAutomaticDownload(): void {
    if (
      this.#disposed ||
      !this.options.preferences.automaticDownloads ||
      this.#state.targetVersion === this.#cancelledAutomaticVersion ||
      this.#probingWifi ||
      this.#downloadPromise ||
      this.#state.phase !== 'available' ||
      !this.options.isWifi
    )
      return
    this.#probingWifi = true
    const revision = this.#state.revision
    void this.options
      .isWifi()
      .then((wifi) => {
        this.#probingWifi = false
        if (revision !== this.#state.revision) {
          this.#tryAutomaticDownload()
        } else if (wifi && !this.#disposed && !this.#downloadPromise) {
          return this.downloadUpdate()
        }
        return undefined
      })
      .catch((error) => {
        this.#probingWifi = false
        this.#log.caught('automatic update download failed', error)
      })
  }

  readonly #handleUpdateNotAvailable = (): void => {
    if (!this.#checkingFeed || this.#disposed) return
    this.#checkingFeed = false
    this.#availableUpdatePolicy = 'optional'
    this.#setState({ phase: 'idle', currentVersion: this.options.currentVersion })
  }

  readonly #handleDownloadProgress = (progress: ProgressInfo): void => {
    if (this.#nativeAttempt && !this.#nativeAttempt.aborted) this.#progress(progress)
  }

  #progress(progress: ProgressInfo): void {
    if (
      this.#installingCached ||
      this.#controller?.signal.aborted ||
      this.#state.phase !== 'downloading'
    )
      return
    this.#setState({
      phase: progress.percent >= 100 ? 'verifying' : 'downloading',
      currentVersion: this.options.currentVersion,
      targetVersion: this.#state.targetVersion,
      updatePolicy: this.#state.updatePolicy,
      percent: Math.max(0, Math.min(100, progress.percent)),
      transferredBytes: progress.transferred,
      totalBytes: progress.total,
      bytesPerSecond: progress.bytesPerSecond,
    })
  }

  readonly #handleUpdateDownloaded = (event: UpdateDownloadedEvent): void => {
    const attempt = this.#nativeAttempt
    if (
      !attempt ||
      attempt.aborted ||
      this.#disposed ||
      attempt !== this.#controller?.signal ||
      !['downloading', 'verifying', 'preparing'].includes(this.#state.phase) ||
      event.version !== this.#state.targetVersion
    )
      return
    const file = this.#selectedArtifact?.fileName
    if (file && event.files?.length && !event.files.some((item) => artifactName(item.url) === file))
      return
    this.#nativeAttempt = undefined
    // 同一版本也可能重试。原生回执只属于这一次已交给 Squirrel 的下载。
    if (this.options.onMacInstallReady && this.updater.autoInstallOnAppQuit) {
      this.#unsubscribeMacInstallReady = this.options.onMacInstallReady(() => {
        if (
          attempt !== this.#controller?.signal ||
          attempt.aborted ||
          this.#state.phase !== 'preparing'
        )
          return
        this.#resetAttempt()
        this.#setState({ ...this.#state, phase: 'downloaded' })
      })
    }
    this.#setState({
      phase: this.#unsubscribeMacInstallReady ? 'preparing' : 'downloaded',
      currentVersion: this.options.currentVersion,
      targetVersion: event.version,
      updatePolicy: this.#state.updatePolicy,
      percent: 100,
    })
  }

  readonly #handleUpdaterError = (error: Error): void => {
    if (
      this.#disposed ||
      this.#controller?.signal.aborted ||
      !['restarting', 'preparing', 'downloading', 'verifying'].includes(this.#state.phase) ||
      (this.#downloadPromise &&
        this.#state.phase !== 'restarting' &&
        !(this.options.onMacInstallReady && this.#state.phase === 'preparing'))
    )
      return
    this.#resetAttempt()
    this.#setError(error, this.#state.targetVersion)
  }

  #setError(error: unknown, targetVersion?: string): void {
    this.#setState({
      ...this.#state,
      phase: 'error',
      currentVersion: this.options.currentVersion,
      targetVersion,
      updatePolicy: optionalWhen(targetVersion, this.#state.updatePolicy),
      error: AppError.getMessage(error),
    })
  }

  #setState(
    state: Omit<
      HostUpdateState<C>,
      'revision' | 'channel' | 'currentVersion' | 'automaticDownloads'
    > &
      Partial<HostUpdateState<C>>
  ): void {
    if (this.#disposed) return
    const { revision: _ignored, ...fields } = state
    const nextState = {
      ...fields,
      currentVersion: this.options.currentVersion,
      channel: this.#channel,
      automaticDownloads: this.options.preferences.automaticDownloads,
    }
    const { revision: _revision, ...currentState } = this.#state
    if (JSON.stringify(currentState) === JSON.stringify(nextState)) return
    this.#state = { ...nextState, revision: this.#state.revision + 1 }
    const snapshot = this.getState()
    for (const listener of this.#listeners) {
      try {
        listener(snapshot)
      } catch (error) {
        this.#log.caught('update state listener failed', error)
      }
    }
  }
}

function artifactName(url: string) {
  try {
    return decodeURIComponent(new URL(url, 'https://update.invalid/').pathname.split('/').at(-1)!)
  } catch {
    return undefined
  }
}
