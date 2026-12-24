// 通过 nodeSubprocessCodeRunner 执行模型程序的用例仅适用 POSIX；直接端口测试在所有平台运行。
/**
 * 办公文档单元的不变量验收：`spec/invariants.md` 里每一条「测试」档的检验器。
 * 用例名以 INV-<编号> 开头，`check:module-ownership` 按这个前缀核对登记表与实现对得上。
 * 大多经真的能力端口像模型的程序那样调，入参与回执都过一遍 JSON；落盘在临时工作区里，外部命令由空间端口替身接住。
 */
import { readFile, stat, symlink } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, test } from 'bun:test'
import { loadImage } from '@napi-rs/canvas'
import {
  beginText,
  endText,
  moveText,
  PDFDocument,
  PDFHexString,
  PDFName,
  setFontAndSize,
  showText,
} from 'pdf-lib'

import {
  OfficeErrorCodes,
  OfficeInputLimits,
  OfficeMarkdownLimits,
  OfficeMarkItDownInputExtensions,
  officeOperations,
  OfficePdfLimits,
  VelarOfficeModule,
  VelarMarkitdownModule,
} from '../index.js'
import { pdfPageText, pdfNeedsVisualCheck } from '../utils/pdf/text.js'
import { sanitizePreviewHtml } from '../utils/preview/sanitize.js'
import { OfficeTuning } from '../utils/tuning.js'

import type { OfficeHarness } from './support.js'
import {
  createHarness,
  failureOf,
  OfficeDeclarations,
  officeSpace,
  pdfWithPages,
  putFile,
  readDocumentProperties,
  runModelProgram,
  typecheckTemplate,
} from './support.js'

const it = test.skipIf(process.platform === 'win32')

const harnesses: OfficeHarness[] = []

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.cleanup()
})

/** 造一个工作区与挂着 `velaros:office` 的空间，测完自动删。 */
async function workspace(options: Parameters<typeof createHarness>[0] = {}) {
  const harness = await createHarness(options)
  harnesses.push(harness)
  return { harness, office: officeSpace(harness.context) }
}

describe('办公文档不变量验收', () => {
  test('INV-21 未内嵌 ToUnicode 的 GB-EUC-H 字体用随包 CMap 还原中文', async () => {
    const { harness, office } = await workspace()
    const doc = await PDFDocument.create()
    const page = doc.addPage([400, 200])
    const context = doc.context
    const font = context.register(
      context.obj({
        Type: 'Font',
        Subtype: 'Type0',
        BaseFont: 'STSong-Light',
        Encoding: 'GB-EUC-H',
        DescendantFonts: [
          context.register(
            context.obj({
              Type: 'Font',
              Subtype: 'CIDFontType0',
              BaseFont: 'STSong-Light',
              CIDSystemInfo: {
                Registry: PDFHexString.of('41646f6265'),
                Ordering: PDFHexString.of('474231'),
                Supplement: 2,
              },
            })
          ),
        ],
      })
    )
    page.node.setFontDictionary(PDFName.of('CJK'), font)
    page.pushOperators(
      beginText(),
      setFontAndSize('CJK', 18),
      moveText(10, 80),
      showText(PDFHexString.of('D6D0CEC4B2E2CAD4')),
      endText()
    )
    await putFile(harness.root, 'gb.pdf', await doc.save())
    expect((await office.call('readPdf', { inputPath: 'gb.pdf' })).pages[0].text).toBe('中文测试')
    expect(
      pdfPageText([
        { str: '当 更 改' },
        { str: '工 程 的' },
        { str: 'Preprocessor Definitions', hasEOL: true },
        { str: '选 项 ， 添 加 宏' },
      ])
    ).toBe('当更改工程的 Preprocessor Definitions\n选项，添加宏')
    expect(pdfNeedsVisualCheck('valid looking string \uFFFD')).toBe(true)
    expect(pdfNeedsVisualCheck('a normal English paragraph')).toBe(false)
  })

  test('INV-21 仅有页码的 PDF 提醒核对，明确选页后按顺序交图，不输出 base64、不重复展示', async () => {
    const { harness, office } = await workspace()
    const inputPath = 'sparse.pdf'
    await putFile(harness.root, inputPath, await pdfWithPages(['1', '2', '3']))
    const images: Array<{ data: string; label: string; mediaType: string }> = []
    harness.context.attachImage = (image) => images.push(image)
    const result = await office.call('readPdf', { inputPath })
    expect(result.visualCheck).toContain('render:true')
    expect(images).toHaveLength(0)
    const shown = await office.call('readPdf', { inputPath, pages: [3, 1, 3], render: true })
    expect(shown.pages.map((item: { page: number }) => item.page)).toEqual([3, 1])
    expect(images.map((image) => image.label)).toEqual([
      'sparse.pdf 第 3/3 页',
      'sparse.pdf 第 1/3 页',
    ])
    expect(images[0]!.mediaType).toBe('image/jpeg')
    const image = await loadImage(Buffer.from(images[0]!.data, 'base64'))
    expect(Math.max(image.width, image.height)).toBe(OfficeTuning.pdf.viewEdge)
    expect(JSON.stringify(shown)).not.toContain(images[0]!.data.slice(0, 80))
    for (const pages of [
      undefined,
      Array.from({ length: OfficePdfLimits.renderPages + 1 }, (_, index) => index + 1),
    ]) {
      expect(
        await failureOf(office.call('readPdf', { inputPath, render: true, pages }))
      ).toMatchObject({ code: 'VALIDATION' })
    }
    expect(
      await failureOf(office.call('readPdf', { inputPath, pages: [1, 4], render: true }))
    ).toMatchObject({ code: OfficeErrorCodes.pdfPageOutOfRange })
    expect(images).toHaveLength(2)
    delete harness.context.attachImage
    expect(
      await failureOf(office.call('readPdf', { inputPath, pages: [1], render: true }))
    ).toMatchObject({ code: 'UNAVAILABLE' })
  })

  it('INV-20 生成模板直接流转原始行，解析实际落盘产物并保留检查范围', async () => {
    const { harness, office } = await workspace()
    const template = await readFile(new URL('../template.js', import.meta.url), 'utf8')
    const outcome = await runModelProgram(
      office,
      `${template}\nexport default {report:await report('reports/checked.docx'),sheet:await spreadsheetFromRows(Array.from({length:32},(_,i)=>['region-'+i,i]),'data/checked.xlsx')}`
    )
    expect(outcome.failed).toBeUndefined()
    const value = outcome.value as any
    expect(value.report).toMatchObject({
      written: { path: join(harness.root, 'reports/checked.docx'), created: true },
      structure: {
        kind: 'docx',
        summary: { headings: 2, tables: 1 },
        maxItems: 10,
        contentTruncated: false,
      },
    })
    expect(value.sheet).toMatchObject({
      written: { path: join(harness.root, 'data/checked.xlsx'), created: true },
      structure: {
        kind: 'xlsx',
        summary: { sheets: 1, previewedSheets: 1 },
        sheets: [{ name: '销售', rowCount: 33, columnCount: 2 }],
        maxItems: 10,
      },
    })
    expect((await stat(value.sheet.written.path)).size).toBeGreaterThan(0)
    expect(value.sheet.structure.sheets[0].rows.length).toBeLessThan(33)
  }, 120_000)

  test('INV-1 读写目标按真实路径都在工作区根内：表格写出', async () => {
    const { office } = await workspace()
    expect(
      await failureOf(
        office.call('createSpreadsheet', { outputPath: '../escaped.xlsx', content: 'a,b\n1,2' })
      )
    ).toMatchObject({
      code: OfficeErrorCodes.pathOutsideProject,
    })
  })

  test('INV-1 读写目标按真实路径都在工作区根内：PDF 读取', async () => {
    const { office } = await workspace()
    expect(await failureOf(office.call('readPdf', { inputPath: '../outside.pdf' }))).toMatchObject({
      code: OfficeErrorCodes.pathOutsideProject,
    })
  })

  test('INV-1 空间给的路径换算只决定怎么解析，换出来的路径照样按根判', async () => {
    const { harness } = await workspace()
    await putFile(harness.root, 'home/docs/paper.pdf', await pdfWithPages(['HOME']))
    const seen: string[] = []
    const home = (path: string) =>
      path.startsWith('~/')
        ? join(harness.root, 'home', path.slice(2))
        : join(harness.root, 'work', path)
    const office = officeSpace({
      ...harness.context,
      office: {
        ...harness.context.office,
        resolvePath: (path) => {
          seen.push(path)
          return home(path)
        },
      },
    })
    const sheet = await office.call('createSpreadsheet', {
      outputPath: '~/sheets/a',
      content: 'a,b\n1,2',
    })
    expect(sheet.path.endsWith(join('home', 'sheets', 'a.xlsx'))).toBe(true)
    const relative = await office.call('createSpreadsheet', {
      outputPath: 'b.xlsx',
      content: 'a,b\n1,2',
    })
    expect(relative.path.endsWith(join('work', 'b.xlsx'))).toBe(true)
    expect(
      (await office.call('readPdf', { inputPath: '~/docs/paper.pdf' })).pages[0].text
    ).toContain('HOME')
    expect(seen).toEqual(['~/sheets/a', 'b.xlsx', '~/docs/paper.pdf'])
    const escaping = officeSpace({
      ...harness.context,
      office: {
        ...harness.context.office,
        resolvePath: () => join(harness.root, '..', 'escaped.xlsx'),
      },
    })
    expect(
      await failureOf(escaping.call('createSpreadsheet', { outputPath: 'x', content: 'a,b\n1,2' }))
    ).toMatchObject({ code: OfficeErrorCodes.pathOutsideProject })
  })

  test('INV-2 入参里没有换执行目录的字段，多给了当场拒绝', async () => {
    for (const field of ['cwd', 'workingDirectory', 'rootPath'])
      expect(OfficeDeclarations).not.toContain(`${field}?:`)
    const { harness, office } = await workspace()
    const failure = await failureOf(
      office.call('createSpreadsheet', {
        outputPath: 'book.xlsx',
        content: 'a,b\n1,2',
        cwd: '/tmp',
      })
    )
    expect(failure.code).toBe('VALIDATION')
    expect(failure.message).toContain('cwd')
    await expect(stat(join(harness.root, 'book.xlsx'))).rejects.toBeDefined()
  })

  test('INV-4 已存在的文件不带 overwrite 不覆盖，Word 追加是例外', async () => {
    const { harness, office } = await workspace()
    await office.call('createSpreadsheet', { outputPath: 'book.xlsx', content: 'a,b\n1,2' })
    const before = await readFile(join(harness.root, 'book.xlsx'))

    const conflict = await failureOf(
      office.call('createSpreadsheet', { outputPath: 'book.xlsx', content: 'a,b\n3,4' })
    )
    expect(conflict.code).toBe(OfficeErrorCodes.outputExists)
    expect(conflict.message).toContain('原文件已保留')
    expect(conflict.message).toContain('明确授权')
    expect(conflict.message).not.toContain('overwrite: true')
    expect(await readFile(join(harness.root, 'book.xlsx'))).toEqual(before)
    expect(
      await office.call('createSpreadsheet', {
        outputPath: 'book.xlsx',
        content: 'a,b\n3,4',
        overwrite: true,
      })
    ).toMatchObject({ created: false })

    await office.call('createWord', { outputPath: 'notes.docx', content: '第一段' })
    const wordBefore = await readFile(join(harness.root, 'notes.docx'))
    const wordConflict = await failureOf(
      office.call('createWord', { outputPath: 'notes.docx', content: '未授权的替换' })
    )
    expect(wordConflict.code).toBe(OfficeErrorCodes.outputExists)
    expect(wordConflict.message).toContain('原文件已保留')
    expect(wordConflict.message).not.toContain('appendMode: true')
    expect(await readFile(join(harness.root, 'notes.docx'))).toEqual(wordBefore)
    expect(
      await office.call('createWord', {
        outputPath: 'notes.docx',
        content: '第二段',
        appendMode: true,
      })
    ).toMatchObject({ created: false })
  })

  test('INV-22 宿主保护优先于覆盖和追加，也保护尚未创建的路径', async () => {
    const { harness, office } = await workspace()
    await office.call('createSpreadsheet', { outputPath: 'original.xlsx', content: 'a,b\n1,2' })
    await office.call('createWord', { outputPath: 'handbook.docx', content: '原文' })
    const spreadsheet = join(harness.root, 'original.xlsx')
    const word = join(harness.root, 'handbook.docx')
    const previous = await readFile(spreadsheet)
    const previousWord = await readFile(word)
    harness.context.office.getProtectedPaths = () => [spreadsheet, 'handbook.docx', 'reserved']
    const protectedOutput = {
      code: OfficeErrorCodes.outputProtected,
      message: expect.stringContaining('写入未执行'),
    }
    for (const outputPath of ['./original', spreadsheet, 'reserved/sub/book.xlsx'])
      expect(
        await failureOf(
          office.call('createSpreadsheet', {
            outputPath,
            content: 'a,b\n3,4',
            overwrite: true,
          })
        )
      ).toMatchObject(protectedOutput)
    expect(
      await failureOf(
        office.call('createWord', {
          outputPath: 'handbook.docx',
          content: '新段落',
          appendMode: true,
        })
      )
    ).toMatchObject(protectedOutput)
    expect(await readFile(spreadsheet)).toEqual(previous)
    expect(await readFile(word)).toEqual(previousWord)
    await expect(stat(join(harness.root, 'reserved'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await office.call('preview', { inputPath: 'original.xlsx' })).toMatchObject({
      kind: 'xlsx',
    })
    expect(
      await office.call('createSpreadsheet', {
        outputPath: 'reserved-copy/book.xlsx',
        content: 'a,b\n1,2',
      })
    ).toMatchObject({ created: true })
  })

  it('INV-22 真实目录和配置路径的符号链接都不能绕过宿主保护', async () => {
    const { harness, office } = await workspace()
    const original = await putFile(harness.root, 'records/book.xlsx', 'original')
    const alias = join(harness.root, 'alias')
    await symlink('records', alias, 'dir')
    for (const [protectedPath, outputPath] of [
      ['records', 'alias/book.xlsx'],
      ['alias', 'records/book.xlsx'],
    ]) {
      harness.context.office.getProtectedPaths = () => [protectedPath]
      expect(
        await failureOf(
          office.call('createSpreadsheet', {
            outputPath,
            overwrite: true,
            content: 'a,b\n1,2',
          })
        )
      ).toMatchObject({ code: OfficeErrorCodes.outputProtected })
    }
    expect(await readFile(original, 'utf8')).toBe('original')
  })

  test('INV-23 预览解析失败如实报告且不修改原件或发布预览', async () => {
    const { harness, office } = await workspace()
    const original = await putFile(harness.root, 'unreadable.xlsx', 'prior document bytes')
    const existingPreview = await putFile(harness.root, 'preview.html', 'prior preview bytes')
    const failure = await failureOf(
      office.call('preview', {
        inputPath: 'unreadable.xlsx',
        outputPath: 'preview.html',
        overwrite: true,
      })
    )
    expect(failure.message).toContain('无法核验')
    expect(failure.message).toContain('预览未修改原件')
    expect(failure.message).toContain('如实报告核验失败')
    expect(await readFile(original, 'utf8')).toBe('prior document bytes')
    expect(await readFile(existingPreview, 'utf8')).toBe('prior preview bytes')
  })

  test('INV-5 外部转换器只经空间端口按原生 argv 执行', async () => {
    const { harness, office } = await workspace({
      availableCommands: ['soffice'],
      converters: 'working',
    })
    await office.call('createWord', { outputPath: 'source.docx', content: '正文' })
    const written = await office.call('wordToPdf', {
      inputPath: 'source.docx',
      outputPath: 'source.pdf',
    })
    expect(written).toMatchObject({ path: join(harness.root, 'source.pdf'), created: true })

    expect(harness.commands.length).toBeGreaterThan(0)
    for (const command of harness.commands) {
      expect(Array.isArray(command.args)).toBe(true)
      // 拼 shell 串的标志：可执行文件名里带空格或 shell 元字符。
      expect(command.file).not.toMatch(/[\s|&;><]/u)
    }
  })

  test('INV-7 预览 HTML 经白名单净化', async () => {
    expect(
      sanitizePreviewHtml('<p onclick="alert(1)">正文<script>alert(2)</script></p>')
    ).not.toMatch(/script|onclick/iu)

    const { harness, office } = await workspace()
    await office.call('createWord', {
      outputPath: 'doc.docx',
      content: '<script>alert(3)</script> 正文',
    })
    await office.call('preview', { inputPath: 'doc.docx', outputPath: 'preview.html' })
    const html = await readFile(join(harness.root, 'preview.html'), 'utf8')
    expect(html).not.toMatch(/<script/iu)
    expect(html).not.toMatch(/\son[a-z]+=/iu)
  })

  test('INV-8 预览缺省不写自动刷新脚本', async () => {
    const { harness, office } = await workspace()
    await office.call('createWord', { outputPath: 'doc.docx', content: '正文' })
    await office.call('preview', { inputPath: 'doc.docx', outputPath: 'quiet.html' })
    expect(await readFile(join(harness.root, 'quiet.html'), 'utf8')).not.toContain(
      'location.reload'
    )
    await office.call('preview', {
      inputPath: 'doc.docx',
      outputPath: 'live.html',
      autoRefresh: true,
    })
    expect(await readFile(join(harness.root, 'live.html'), 'utf8')).toContain('location.reload')
  })

  test('INV-9 生成的文档不带产品名', async () => {
    const { harness, office } = await workspace()
    await office.call('createWord', { outputPath: 'doc.docx', content: '正文' })
    await office.call('createSpreadsheet', { outputPath: 'book.xlsx', content: 'a,b\n1,2' })
    await office.call('createPresentation', { outputPath: 'deck.pptx', content: '# 第一页\n正文' })
    for (const name of ['doc.docx', 'book.xlsx', 'deck.pptx']) {
      const properties = await readDocumentProperties(join(harness.root, name))
      expect(`${name}:${/velaros/iu.test(properties)}`).toBe(`${name}:false`)
    }
  })

  test('INV-10 截断如实标记：摘要报文档里的真实数量', async () => {
    const { office } = await workspace()
    await office.call('createPresentation', {
      outputPath: 'deck.pptx',
      content: ['# 一\n正文', '# 二\n正文', '# 三\n正文', '# 四\n正文', '# 五\n正文'].join('\n'),
    })
    const preview = await office.call('preview', { inputPath: 'deck.pptx', maxItems: 2 })
    expect(preview.summary).toMatchObject({ slides: 5, previewedSlides: 2 })
    expect(preview.slides).toHaveLength(2)
  })

  test('INV-13 缺转换器与转换失败抛带专属码的错误，message 说清缺什么、日志的结尾', async () => {
    const missing = await workspace()
    await missing.office.call('createWord', { outputPath: 'doc.docx', content: '正文' })
    const noLibreOffice = await failureOf(
      missing.office.call('wordToPdf', { inputPath: 'doc.docx', outputPath: 'doc.pdf' })
    )
    expect(noLibreOffice.code).toBe(OfficeErrorCodes.converterMissing)
    expect(noLibreOffice.message).toContain('LibreOffice')
    expect(noLibreOffice.message).toContain('不要自己去装')
    expect(
      await failureOf(
        missing.office.call('latexToPdf', {
          outputPath: 'paper.pdf',
          latexSource: '\\documentclass{article}',
        })
      )
    ).toMatchObject({
      code: OfficeErrorCodes.converterMissing,
    })
    await putFile(missing.harness.root, 'note.md', '# 标题')
    expect(
      await failureOf(missing.office.call('toMarkdown', { inputPath: 'note.md' }))
    ).toMatchObject({ code: OfficeErrorCodes.markItDownUnavailable })

    const failing = await workspace({ availableCommands: ['tectonic'], converters: 'failing' })
    const compileError = await failureOf(
      failing.office.call('latexToPdf', {
        outputPath: 'paper.pdf',
        latexSource: '\\documentclass{article}\n\\badmacro',
      })
    )
    expect(compileError.code).toBe(OfficeErrorCodes.conversionFailed)
    expect(compileError.message).toContain('Undefined control sequence')
    expect(await readFile(join(failing.harness.root, 'paper.tex'), 'utf8')).toContain('\\badmacro')
  })

  test('INV-18 写前失败标成没有写入，转换后失败保留已提交源码与原错误', async () => {
    /** 直接调操作，拿到带上下文的原始错误（代码面只交给程序 code 与 message）。 */
    const raw = async (run: () => Promise<unknown>) => {
      try {
        await run()
      } catch (error) {
        return error as { code: string; context?: Record<string, unknown> }
      }
      throw new Error('应当失败，却成功了')
    }
    const { harness } = await workspace()
    const ctx = harness.context
    await officeOperations.createWord({ outputPath: 'doc.docx', content: '正文' }, ctx)
    for (const failure of [
      await raw(() =>
        officeOperations.createSpreadsheet({ outputPath: '../x.xlsx', content: 'a,b\n1,2' }, ctx)
      ),
      await raw(() =>
        officeOperations.createWord({ outputPath: 'doc.docx', content: '又一份' }, ctx)
      ),
      await raw(() => officeOperations.readPdf({ inputPath: 'missing.pdf' }, ctx)),
      await raw(() =>
        officeOperations.wordToPdf({ inputPath: 'doc.docx', outputPath: 'doc.pdf' }, ctx)
      ),
      await raw(() =>
        officeOperations.createSpreadsheet(
          { outputPath: 'y.xlsx', content: 'a\n1', sheets: [{ name: 's' }] } as never,
          ctx
        )
      ),
    ])
      expect(failure.context?.executionOutcome, failure.code).toBe('not-applied')

    // LaTeX 的源码已写入；即使编译失败，也必须点名真实产物并保留转换错误。
    const failing = await workspace({ availableCommands: ['tectonic'], converters: 'failing' })
    const compile = await raw(() =>
      officeOperations.latexToPdf(
        { outputPath: 'paper.pdf', latexSource: '\\documentclass{article}\n\\badmacro' },
        failing.harness.context
      )
    )
    expect(compile.code).toBe(OfficeErrorCodes.conversionFailed)
    expect(compile.context?.executionOutcome).toBe('applied')
    expect(compile.context?.applied).toEqual([join(failing.harness.root, 'paper.tex')])
    expect(await readFile(join(failing.harness.root, 'paper.tex'), 'utf8')).toContain('\\badmacro')
    await expect(stat(join(failing.harness.root, 'paper.pdf'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  test('INV-19 preview 与 toMarkdown 不给 outputPath 只是读，登记成没有效果', async () => {
    const { harness } = await workspace()
    const recorded: string[] = []
    const ctx = { ...harness.context, recordEffect: (effect: 'none') => void recorded.push(effect) }
    await officeOperations.createWord({ outputPath: 'doc.docx', content: '正文' }, harness.context)

    await officeOperations.preview({ inputPath: 'doc.docx' }, ctx)
    expect(recorded).toEqual(['none'])
    // 没装 MarkItDown 也一样：登记在做事之前，读失败同样没有效果
    await failureOf(officeOperations.toMarkdown({ inputPath: 'doc.docx' }, ctx))
    expect(recorded).toEqual(['none', 'none'])

    // 给了 outputPath 就是写：不登记，运行时照声明记成写入
    await officeOperations.preview({ inputPath: 'doc.docx', outputPath: 'doc.html' }, ctx)
    expect(recorded).toEqual(['none', 'none'])
  })

  test('INV-14 入参在做事之前核对，不合法一步都不做', async () => {
    const { harness, office } = await workspace({
      availableCommands: ['soffice', 'tectonic'],
      converters: 'working',
    })
    const neither = await failureOf(office.call('createWord', { outputPath: 'a.docx' }))
    expect(neither.code).toBe('VALIDATION')
    expect(neither.message).toContain('content')
    expect(
      (
        await failureOf(
          office.call('createWord', {
            outputPath: 'b.docx',
            content: '正文',
            blocks: [{ kind: 'pageBreak' }],
          })
        )
      ).code
    ).toBe('VALIDATION')
    expect(
      (await failureOf(office.call('readPdf', { inputPath: 'x.pdf', pages: [1], maxPages: 2 })))
        .code
    ).toBe('VALIDATION')
    expect(
      (
        await failureOf(
          office.call('latexToPdf', {
            outputPath: 'c.pdf',
            latexSource: 'x',
            runs: OfficePdfLimits.compileRuns + 1,
          })
        )
      ).code
    ).toBe('VALIDATION')
    const tooLong = await failureOf(
      office.call('createWord', {
        outputPath: 'd.docx',
        title: 'x'.repeat(OfficeInputLimits.titleChars + 1),
        content: '正文',
      })
    )
    expect(tooLong.code).toBe('VALIDATION')
    expect(tooLong.message).toContain('title')
    let rootCalls = 0
    const invalidSheets = await failureOf(
      officeOperations.createSpreadsheet(
        {
          outputPath: 'invalid-sheets.xlsx',
          content: JSON.stringify([
            {
              name: 'x'.repeat(OfficeInputLimits.spreadsheet.sheetNameChars + 1),
              rows: [['must survive']],
            },
          ]),
        },
        {
          ...harness.context,
          office: {
            ...harness.context.office,
            getRootPath: () => {
              rootCalls += 1
              return harness.root
            },
          },
        }
      )
    )
    expect(invalidSheets.code).toBe('VALIDATION')
    expect(invalidSheets.message).toContain('content.0.name')
    expect(rootCalls).toBe(0)
    await putFile(harness.root, 'paper.pdf', await pdfWithPages(['page']))
    const cjkStamp = await failureOf(
      office.call('editPdf', {
        inputPath: 'paper.pdf',
        outputPath: 'e.pdf',
        textStamps: [{ text: 'OK' }, { text: '内部资料' }],
      })
    )
    expect(cjkStamp.code).toBe('VALIDATION')
    expect(cjkStamp.message).toContain('textStamps[1].text')
    expect(harness.commands).toEqual([])
    for (const name of [
      'a.docx',
      'b.docx',
      'c.pdf',
      'c.tex',
      'd.docx',
      'e.pdf',
      'invalid-sheets.xlsx',
    ])
      await expect(stat(join(harness.root, name))).rejects.toBeDefined()

    const serialized = await office.call('createSpreadsheet', {
      outputPath: 'serialized-sheets.xlsx',
      content: JSON.stringify([{ name: '保留结构', rows: [['must survive']] }]),
    })
    const preview = await office.call('preview', { inputPath: serialized.path })
    expect(preview.sheets).toEqual([
      { name: '保留结构', rowCount: 1, columnCount: 1, rows: [['must survive']] },
    ])
    expect(harness.commands).toEqual([])
  })

  it('INV-15 模型面是 velaros:office：声明从源码生成，模型的程序照它调到真实操作', async () => {
    expect(VelarOfficeModule.specifier).toBe('velaros:office')
    expect([...VelarOfficeModule.methods].sort()).toEqual(
      [
        'createPresentation',
        'createSpreadsheet',
        'createWord',
        'editPdf',
        'latexToPdf',
        'preview',
        'readPdf',
        'wordToPdf',
      ].sort()
    )
    expect(VelarOfficeModule.declarations).toBe(OfficeDeclarations)
    expect(JSON.stringify(VelarOfficeModule)).not.toMatch(/toMarkdown|markitdown/i)
    expect(VelarMarkitdownModule.specifier).toBe('velaros:markitdown')
    expect(VelarMarkitdownModule.methods).toEqual(['toMarkdown'])
    for (const hidden of [
      'OfficeOperationContext',
      'OfficeSpacePort',
      'prepareMutation',
      'pdfToWord',
      'convertPdfToWord',
    ])
      expect(OfficeDeclarations).not.toContain(hidden)

    const { harness, office } = await workspace()
    await putFile(
      harness.root,
      'paper.pdf',
      await pdfWithPages(['first page text', 'second page text'])
    )
    const result = await runModelProgram(
      office,
      `import { createWord, readPdf } from 'velaros:office'
const pdf = await readPdf({ inputPath: 'paper.pdf' })
const written = await createWord({ outputPath: 'paper.docx', blocks: pdf.pages.map((page) => ({ kind: 'paragraph', text: page.text })) })
export const pages = pdf.pageCount
export const bytes = written.bytes
`
    )
    expect(result.failed).toBeUndefined()
    expect(result.value).toMatchObject({ pages: 2 })
    expect((result.value as { bytes: number }).bytes).toBeGreaterThan(0)
  }, 120_000)

  test('INV-16 声明里写给模型的数字就是常量表里的', () => {
    const expected = [
      `最多 ${OfficeInputLimits.pathChars} 个字符`,
      `title 最多 ${OfficeInputLimits.titleChars} 个字符`,
      `author 最多 ${OfficeInputLimits.shortFieldChars} 个字符`,
      `最多 ${OfficeInputLimits.word.blocks} 块`,
      `摘要，最多 ${OfficeInputLimits.word.abstractChars} 个字符`,
      `最多 ${OfficeInputLimits.keywords} 个，每个最多 ${OfficeInputLimits.tinyFieldChars} 个字符`,
      `最多 ${OfficeInputLimits.presentation.slides} 页，每页最多 ${OfficeInputLimits.presentation.elements} 个元素`,
      `正文最多 ${OfficeInputLimits.presentation.autoBodyChars} 字符`,
      `最多 ${OfficeInputLimits.spreadsheet.sheets} 张`,
      `name 最多 ${OfficeInputLimits.spreadsheet.sheetNameChars} 个字符`,
      `最多 ${OfficeInputLimits.spreadsheet.rows} 行、每行最多 ${OfficeInputLimits.spreadsheet.columns} 格`,
      `都不给就读前 ${OfficePdfLimits.defaultReadPages} 页`,
      `并指定 pages，最多 ${OfficePdfLimits.renderPages} 页`,
      `缺省 ${OfficeTuning.pdf.latexRuns}，最多 ${OfficePdfLimits.compileRuns}`,
      `三个列表各最多 ${OfficePdfLimits.pageList} 项`,
      `最多 ${OfficePdfLimits.textStamps} 条`,
      `text 最多 ${OfficePdfLimits.textStampChars} 个字符`,
      `字号（${OfficePdfLimits.minFontSize} 到 ${OfficePdfLimits.maxFontSize}`,
      `缺省 ${OfficeTuning.preview.items}`,
      '给得比上限大时按上限返回',
    ]
    for (const text of expected) expect(OfficeDeclarations).toContain(text)
    for (const text of [
      `缺省 ${OfficeTuning.markdown.returnChars}，${OfficeMarkdownLimits.minReturnChars} 到 ${OfficeMarkdownLimits.maxReturnChars}`,
      OfficeMarkItDownInputExtensions.slice(0, -1).join('、'),
    ])
      expect(VelarMarkitdownModule.declarations).toContain(text)
  })

  test('INV-17 代码模版照真实声明过类型检查，不嵌进声明', () => {
    const template = VelarOfficeModule.template
    expect(typecheckTemplate(template)).toEqual([])
    expect(template.match(/^import .* from 'velaros:office'$/gmu)).toHaveLength(1)
    expect(OfficeDeclarations).not.toContain('代码模版')
    expect(template).toContain('只是示例')
  })
})
