import type { Nullable } from './ConversationContracts.js'
import type { ProgressInfo } from 'electron-updater'

import { Log } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { TimerScope } from '@velaros-ai/velaros/core/utils/TimerScope'

import type { CoreUpdateReuseEntry } from './CoreUpdateReuse.js'
import type { UpdateDownloadCache } from './UpdateDownloadCache.js'

const DownloadRetryLimit = 3
const DownloadRetryDelayMs = 1000

/** 每次续传只按本次实际下载的字节计算速率。切换介质或回退整包时重新计数。 */
export async function downloadReleaseArtifact(options: {
  cache: UpdateDownloadCache
  artifact: Parameters<UpdateDownloadCache['download']>[0]
  fetchArtifact: (init: RequestInit) => Promise<Response>
  signal: AbortSignal
  progress: (progress: ProgressInfo) => void
  reuse?: readonly CoreUpdateReuseEntry[]
  transition: (
    state:
      | { phase: 'downloading'; retryAttempt?: undefined }
      | {
          phase: 'retrying'
          retryAttempt: number
          bytesPerSecond: number
        }
  ) => void
}): Promise<string> {
  const { cache, artifact, fetchArtifact, signal, progress, reuse, transition } = options
  const total = artifact.sizeBytes
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    transition({ phase: 'downloading', retryAttempt: undefined })
    const started = Date.now()
    let initialBytes: Nullable<number> = null
    try {
      return await cache.download(
        artifact,
        fetchArtifact,
        signal,
        (transferred) => {
          if (initialBytes === null || transferred < initialBytes) initialBytes = transferred
          progress({
            total,
            transferred,
            percent: (transferred / total) * 100,
            delta: 0,
            bytesPerSecond: Math.round(
              ((transferred - initialBytes) * 1000) / Math.max(1, Date.now() - started)
            ),
          })
        },
        reuse
      )
    } catch (error) {
      if (
        signal.aborted ||
        !(error instanceof AppError) ||
        error.code !== 'NETWORK' ||
        attempt >= DownloadRetryLimit
      )
        throw error
      Log.tag('UpdateTransfer').caught('update download interrupted; resuming cached bytes', error)
      transition({ phase: 'retrying', retryAttempt: attempt + 1, bytesPerSecond: 0 })
      await TimerScope.sleep(DownloadRetryDelayMs * 2 ** attempt, {
        signal,
        label: 'UpdateTransfer.retry',
      })
    }
  }
}
