/**
 * pdfjs 运行时：`PdfjsRuntime` 与整个进程唯一的 `pdfjsRuntime`。接口 `PdfjsRuntimeApi` 在本文件的类上方。
 * 静态导入的 pdfjs 模块由 ESM 复用，每次取用先补齐它在 Node 里要用的浏览器图形全局。
 */

import { readFile } from 'node:fs/promises'

import { createCanvas } from '@napi-rs/canvas'

import { isUndefined, Log, waitWithSignal } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import { ModelImageLimits } from '@velaros-ai/kernel'

import { OfficeErrorCodes } from '../../contract/constants.js'
import type { OfficePdfPage } from '../../types/office.js'
import type { ExtractedPdfText, PdfjsModule } from '../../types/pdf.js'
import { loadPdfjs, pdfjsResources } from '../../utils/pdf/pdfjs-globals.js'
import { pdfPageText } from '../../utils/pdf/text.js'
import { OfficeTuning } from '../../utils/tuning.js'

const log = Log.tag('PdfjsRuntime')

/**
 * pdfjs 运行时：进程里只此一份。谁要用 pdfjs 都经它拿，免得各处各自补一遍 Node 图形全局、
 * 各自算一遍标准字体目录。实例是 `pdfjsRuntime`。
 */
export interface PdfjsRuntimeApi {
  /** 拿到已经补好 Node 全局的 pdfjs 模块。 */
  load(): Promise<PdfjsModule>
  /** 逐页提取文本型 PDF 的可选择文本；pages 指定离散页码，maxPages 只读前若干页，都不给就整本读。 */
  extractTextPages(
    path: string,
    options: { signal: AbortSignal; pages?: readonly number[]; maxPages?: number; render?: boolean }
  ): Promise<ExtractedPdfText>
}

export class PdfjsRuntime implements PdfjsRuntimeApi {
  public async load(): Promise<PdfjsModule> {
    return loadPdfjs()
  }

  public async extractTextPages(
    path: string,
    options: { signal: AbortSignal; pages?: readonly number[]; maxPages?: number; render?: boolean }
  ): Promise<ExtractedPdfText> {
    const { signal } = options
    signal.throwIfAborted()
    const pdfjs = await this.load()
    signal.throwIfAborted()
    const bytes = new Uint8Array(await waitWithSignal(readFile(path, { signal }), signal))
    signal.throwIfAborted()
    const loadingTask = pdfjs.getDocument({
      data: bytes,
      ...pdfjsResources(),
    })
    try {
      const document = await waitWithSignal(loadingTask.promise, signal)
      const pageCount = document.numPages
      const requestedPages = options.pages
        ? [...new Set(options.pages)]
        : Array.from(
            { length: Math.min(pageCount, options.maxPages ?? pageCount) },
            (_, index) => index + 1
          )
      const invalidPage = requestedPages.find(
        (pageNumber) => pageNumber < 1 || pageNumber > pageCount
      )
      if (!isUndefined(invalidPage)) {
        throw new AppError(
          OfficeErrorCodes.pdfPageOutOfRange,
          `这份 PDF 只有 ${pageCount} 页，页码 ${invalidPage} 超出范围。`
        )
      }
      const pages: OfficePdfPage[] = []
      const images: ExtractedPdfText['images'] = []
      for (const pageNumber of requestedPages) {
        signal.throwIfAborted()
        const page = await waitWithSignal(document.getPage(pageNumber), signal)
        signal.throwIfAborted()
        let text = ''
        try {
          const content = await waitWithSignal(page.getTextContent(), signal)
          text = pdfPageText(content.items)
        } catch (error) {
          signal.throwIfAborted()
          if (!options.render) throw error
          log.debug('PDF 文字层读取失败，继续渲染指定页', { pageNumber, error })
        }
        pages.push({ page: pageNumber, text })
        if (!options.render) continue
        signal.throwIfAborted()
        const size = page.getViewport({ scale: 1 })
        const edge = Math.max(size.width, size.height)
        if (!Number.isFinite(edge) || edge <= 0)
          throw new AppError(OfficeErrorCodes.pdfPageInvalid, 'PDF 页面尺寸无效')
        const viewport = page.getViewport({ scale: OfficeTuning.pdf.viewEdge / edge })
        const canvas = createCanvas(
          Math.max(1, Math.round(viewport.width)),
          Math.max(1, Math.round(viewport.height))
        )
        await waitWithSignal(
          page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise,
          signal
        )
        signal.throwIfAborted()
        const jpeg = await waitWithSignal(
          canvas.encode('jpeg', OfficeTuning.pdf.viewQuality),
          signal
        )
        const data = jpeg.toString('base64')
        if (data.length > ModelImageLimits.imageBytes)
          throw new AppError('LIMIT', `PDF 第 ${pageNumber} 页渲染后超过单图交付上限`)
        images.push({ page: pageNumber, data })
      }
      return { pageCount, pages, images }
    } finally {
      try {
        await loadingTask.destroy()
      } finally {
        signal.throwIfAborted()
      }
    }
  }
}

/** 整个进程共用的 pdfjs 运行时。 */
export const pdfjsRuntime: PdfjsRuntimeApi = new PdfjsRuntime()
