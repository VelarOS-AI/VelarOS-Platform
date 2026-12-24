import type { BrowserWindow, Session, WebContents, Net } from 'electron'
import type { Nullable } from './ConversationContracts.js'
import { numberOrNull } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { TimerScope } from '@velaros-ai/velaros/core/utils/TimerScope'

interface WebPage {
  load(url: string, signal: AbortSignal): Promise<void>
  evaluate<T>(expression: string): Promise<T>
  url(): string
  loading(): boolean
  close(): void
}

type PageError = (
  code: 'TIMEOUT' | 'VALIDATION',
  message: string,
  details: { key: string; params: Record<string, number | string> }
) => AppError

interface PageOptions {
  BrowserWindow: typeof BrowserWindow
  net: Pick<Net, 'request'>
  session: () => Session
  devTools: boolean
  tag?: (window: BrowserWindow) => void
  error?: PageError
}

const hiddenWindows = new WeakSet<BrowserWindow>()
const preparedSessions = new WeakSet<Session>()
export function isWebSearchWindow(window: BrowserWindow): boolean {
  return hiddenWindows.has(window)
}

/** 无头页面的窗口尺寸：按常见桌面宽度排版，搜索结果页给的是桌面版。 */
const WebSearchPageSize = { width: 1280, height: 900 } as const
/** 同时最多开几个无头页面；多出来的排队。 */
const MaxOpenPages = 4
/** 一次加载的兜底上限：平时由 `velaros:web` 按它自己的时限触发 signal 停下，这里只防页面永远不停。 */
const LoadBackstopMs = 45_000
/** 导航被页面自己的跳转打断（ERR_ABORTED）之后，最多再等多久让它停下来。 */
const RedirectSettleMs = 8_000
/** Chromium 的「导航被取消」：客户端跳转常见，页面其实在往下走。 */
const ErrAborted = -3
/** Chromium 的通用失败：地址是个要下载的文件时，导航不落文档，loadURL 就以它失败。 */
const ErrFailed = -2
/** 加载以 ERR_FAILED 失败之后，最多再等多久让会话报来这一页被拦下的下载：它比 loadURL 的失败晚到一点（实测一毫秒上下）。 */
const DownloadNoticeMs = 1_000
/** 主框架拒跑脚本时 Electron 交回的拒绝原因（就是这个字符串）：页面禁了脚本——响应头的 CSP 带 sandbox，又没给 allow-scripts。 */
const ScriptNotRun = 'Script not run'
/** 接调试器用的 DevTools 协议版本。 */
const DevToolsProtocolVersion = '1.3'

/**
 * `velaros:web` 的无头页面：不显示的窗口，独立分区——不带用户在内置浏览器里的登录，搜索分区由产品提供；
 * 权限请求一律拒绝，弹窗一律不开，下载一律取消，静音。同时最多开 MaxOpenPages 个，多的排队；关页面就是释放。
 * 不算应用窗口。搜索引擎的跳转链接在同一分区里解析真实地址。
 * 页面禁了脚本时，读页面的那段脚本改经 DevTools 协议跑（见 `evaluateInPage`）。
 */
export class WebSearchPages {
  public constructor(private readonly options: PageOptions) {}
  private open = 0
  private readonly waiting: Array<() => void> = []
  private preparedSession: Nullable<Session> = null

  /** 开一个无头页面；前面的页面没关完就排队，取消了就不开。 */
  public async openPage(signal: AbortSignal): Promise<WebPage> {
    await this.acquire(signal)
    try {
      signal.throwIfAborted()
      return this.createPage()
    } catch (error) {
      this.release()
      throw error
    }
  }

  /** 跟一跳服务端跳转、不加载目标：同一个分区里发请求，读跳转的 Location；不是跳转交回 null。 */
  public resolveRedirect(url: string, signal: AbortSignal): Promise<Nullable<string>> {
    signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const request = this.options.net.request({
        url,
        redirect: 'manual',
        session: this.prepareSession(),
        useSessionCookies: true,
      })
      const finish = (): void => signal.removeEventListener('abort', abort)
      const abort = (): void => {
        finish()
        request.abort()
        reject(AppError.from(signal.reason))
      }
      signal.addEventListener('abort', abort, { once: true })
      request.on('redirect', (_status, _method, location) => {
        finish()
        resolve(location)
        request.abort()
      })
      request.on('response', (response) => {
        finish()
        resolve(null)
        response.on('data', () => undefined)
      })
      request.on('error', (error) => {
        finish()
        reject(AppError.from(error))
      })
      request.end()
    })
  }

  private createPage(): WebPage {
    const window = new this.options.BrowserWindow({
      ...WebSearchPageSize,
      show: false,
      skipTaskbar: true,
      webPreferences: {
        session: this.prepareSession(),
        devTools: this.options.devTools,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: true,
        backgroundThrottling: false,
      },
    })
    hiddenWindows.add(window)
    const contents = window.webContents
    try {
      this.options.tag?.(window)
      contents.setAudioMuted(true)
      contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    } catch (error) {
      window.destroy()
      throw error
    }
    let closed = false
    const close = (): void => {
      if (closed) return
      closed = true
      try {
        if (!window.isDestroyed()) window.destroy()
      } finally {
        this.release()
      }
    }
    window.on('closed', close)
    return {
      load: (url, signal) => loadPage(contents, url, signal, this.options.error),
      evaluate: <T>(expression: string) => evaluateInPage<T>(contents, expression),
      url: () => (contents.isDestroyed() ? '' : contents.getURL()),
      // 页面加载完又自己跳走也算还在加载：读到的得是最后落下的那一页
      loading: () => !contents.isDestroyed() && contents.isLoadingMainFrame(),
      close,
    }
  }

  /**
   * 分区第一次用时装上：权限一律拒绝；下载一律取消——不然 Electron 按默认的做法弹保存对话框，从一个看不见的窗口弹出来；
   * 用户代理去掉 Electron 与应用名，搜索引擎给的是普通桌面版页面。
   */
  private prepareSession(): Session {
    if (this.preparedSession) return this.preparedSession
    const session = this.options.session()
    if (preparedSessions.has(session)) return session
    session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    session.setPermissionCheckHandler(() => false)
    session.on('will-download', (event) => event.preventDefault())
    session.setUserAgent(
      session
        .getUserAgent()
        .replace(/\s+Electron\/\S+/u, '')
        .replace(/\s+velaros[\w-]*\/\S+/iu, '')
    )
    preparedSessions.add(session)
    this.preparedSession = session
    return session
  }

  private acquire(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (this.open < MaxOpenPages) {
      this.open += 1
      return Promise.resolve()
    }
    return new Promise((resolve, reject) => {
      const grant = (): void => {
        signal.removeEventListener('abort', abort)
        this.open += 1
        resolve()
      }
      const abort = (): void => {
        const index = this.waiting.indexOf(grant)
        if (index >= 0) this.waiting.splice(index, 1)
        reject(AppError.from(signal.reason))
      }
      signal.addEventListener('abort', abort, { once: true })
      this.waiting.push(grant)
    })
  }

  private release(): void {
    this.open -= 1
    this.waiting.shift()?.()
  }
}

/**
 * 打开地址，等到页面加载完。页面自己的客户端跳转会把这次导航打断（ERR_ABORTED），那不算失败：
 * 再等它停下来。地址是个要下载的文件（导航以 ERR_FAILED 失败，会话报来这一页被拦下的下载）就以这件事失败，说清楚是什么文件、怎么读。
 * signal 触发（`velaros:web` 的时限到了、调用取消了）就停止加载并失败；兜底上限到了也失败。
 */
async function loadPage(
  contents: WebContents,
  url: string,
  signal: AbortSignal,
  userFacingError: PageError = (code, message) => new AppError(code, message)
): Promise<void> {
  signal.throwIfAborted()
  const timers = new TimerScope({ name: 'WebSearchPages.load' })
  // 外层加载可先于 Chromium 导航等待结束，加载收尾必须一并撤销该等待的监听。
  const navigation = new AbortController()
  const downloads = watchDownloads(contents, timers)
  let stop = (): void => undefined
  const stopped = new Promise<never>((_resolve, reject) => {
    const abort = (): void => {
      if (!contents.isDestroyed()) contents.stop()
      reject(AppError.from(signal.reason))
    }
    timers.after(
      LoadBackstopMs,
      () =>
        reject(
          userFacingError('TIMEOUT', `网页 ${LoadBackstopMs / 1000} 秒还没加载完：${url}`, {
            key: 'errors.webSearch.loadTimeout',
            params: { seconds: LoadBackstopMs / 1000, url },
          })
        ),
      { label: 'web-page-load-backstop' }
    )
    signal.addEventListener('abort', abort, { once: true })
    stop = () => signal.removeEventListener('abort', abort)
  })
  try {
    await Promise.race([
      contents.loadURL(url).catch(async (error: unknown) => {
        const code = readLoadErrorCode(error)
        const download = code === ErrFailed ? await downloads.next() : null
        if (download) throw downloadError(url, download, userFacingError)
        if (code !== ErrAborted) throw error
        await waitForStop(contents, timers, navigation.signal)
      }),
      stopped,
    ])
  } finally {
    navigation.abort()
    downloads.stop()
    stop()
    timers.dispose()
  }
}

/**
 * 在页面里当场跑一段表达式。先在主框架上跑：webContents.executeJavaScript 要等整页加载完才执行，结果一出现就读就做不到了。
 * 页面禁了脚本（响应头 CSP 带 sandbox，比如 raw.githubusercontent.com 上的文件）时主框架拒跑，改经 DevTools 协议在同一页里求值：
 * 页面自己的脚本照样不跑，跑的只是 `velaros:web` 读页面的这一段。
 */
async function evaluateInPage<T>(contents: WebContents, expression: string): Promise<T> {
  try {
    return (await contents.mainFrame.executeJavaScript(expression, true)) as T
  } catch (error) {
    if (error !== ScriptNotRun) throw error
    return evaluateThroughDevTools<T>(contents, expression)
  }
}

/** DevTools 协议 `Runtime.evaluate` 的回包里用得上的部分：按值交回的结果，或者脚本抛了没接住的异常。 */
interface DevToolsEvaluation {
  result?: { value?: unknown }
  exceptionDetails?: { text: string; exception?: { description?: string } }
}

/**
 * 经 DevTools 协议在主框架的页面环境里求值：和主框架上跑的一样按值交回、等 promise 落定、算用户手势；
 * 脚本抛了没接住的异常就抛 EXECUTION_FAILED，带上异常的原话。调试器头一回用时接上，关页面时随窗口一起断开。
 */
async function evaluateThroughDevTools<T>(contents: WebContents, expression: string): Promise<T> {
  if (!contents.debugger.isAttached()) contents.debugger.attach(DevToolsProtocolVersion)
  const evaluation = (await contents.debugger.sendCommand('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  })) as DevToolsEvaluation
  const failure = evaluation.exceptionDetails
  if (failure)
    throw new AppError('EXECUTION_FAILED', failure.exception?.description ?? failure.text)
  return evaluation.result?.value as T
}

/** loadURL 的失败带 Chromium 的错误码（负数）；读不出来是 null。 */
function readLoadErrorCode(error: unknown): Nullable<number> {
  return numberOrNull((error as Nullable<{ errno?: unknown }>)?.errno)
}

/** 等页面停止加载；已经停了立刻回，最多等 RedirectSettleMs。 */
function waitForStop(
  contents: WebContents,
  timers: TimerScope,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  if (contents.isDestroyed() || !contents.isLoading()) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      settle.cancel()
      contents.removeListener('did-stop-loading', done)
      signal.removeEventListener('abort', abort)
    }
    const done = (): void => {
      cleanup()
      resolve()
    }
    const abort = (): void => {
      cleanup()
      reject(AppError.from(signal.reason))
    }
    const settle = timers.after(RedirectSettleMs, done, { label: 'web-page-redirect-settle' })
    signal.addEventListener('abort', abort, { once: true })
    contents.once('did-stop-loading', done)
  })
}

/** 这一页被拦下的下载是什么：拦下之后 DownloadItem 就不能再用了，媒体类型与建议的文件名当场读出来。 */
interface BlockedDownload {
  mimeType: string
  filename: string
}

/** 一次加载期间盯着这一页的下载：`next` 交回拦下的那个，`stop` 摘掉监听。 */
interface DownloadWatch {
  next(): Promise<Nullable<BlockedDownload>>
  stop(): void
}

/**
 * 在一次加载期间盯着这一页的下载：取消是会话统一做的（见 prepareSession），这里只记下拦下的是什么。
 * `next` 交回这次加载里已经拦下的那个；还没有就最多等 DownloadNoticeMs，等不到交回 null。
 */
function watchDownloads(contents: WebContents, timers: TimerScope): DownloadWatch {
  // 页面关掉之后 webContents 就不能再用，会话先拿住，摘监听时用
  const session = contents.session
  let active = true
  let blocked: Nullable<BlockedDownload> = null
  let notify = (): void => undefined
  const seen = (_event: Electron.Event, item: Electron.DownloadItem, source: WebContents): void => {
    if (source !== contents) return
    blocked = { mimeType: item.getMimeType(), filename: item.getFilename() }
    notify()
  }
  session.on('will-download', seen)
  return {
    next: () => {
      if (!active || blocked) return Promise.resolve(blocked)
      return new Promise((resolve) => {
        const answer = (): void => {
          wait.cancel()
          resolve(blocked)
        }
        const wait = timers.after(DownloadNoticeMs, answer, { label: 'web-page-download-notice' })
        notify = answer
      })
    },
    stop: () => {
      active = false
      session.removeListener('will-download', seen)
      notify()
    },
  }
}

/**
 * 地址是个要下载的文件，不是网页（CSV、YAML、压缩包，或者响应头要求当附件下载）：说清楚是什么文件、怎么换条路读。
 * 模型看到的是 `velaros:web` 包过的「打不开 <url>：<这句>」。
 */
function downloadError(
  url: string,
  { filename, mimeType }: BlockedDownload,
  userFacingError: PageError
): AppError {
  return userFacingError(
    'VALIDATION',
    `这个地址是要下载的文件 ${filename}（${mimeType}），不是网页，read 读不了；` +
      `要读就先下载下来（比如用命令 curl -L -o '${filename}' '${url}'），再读下载下来的文件`,
    { key: 'errors.webSearch.fileDownload', params: { filename, mimeType, url } }
  )
}
