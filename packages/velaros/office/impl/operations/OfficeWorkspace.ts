/**
 * 工作区操作：`OfficeWorkspace` 与整个进程唯一的 `officeWorkspace`。接口 `OfficeWorkspaceApi` 在本文件的类上方。
 * 所有操作的读写路径都经它；路径包含门只有这一处，别处不要自己 resolve 完就用。
 */

import { isBlank } from '@velaros-ai/core'

import type { OfficeOperationContext } from '../../contract/requires.js'
import type { OfficeWordInput } from '../../types/office.js'
import type { OfficePreparedOutput } from '../../types/output.js'
import {
  prepareOfficeOutputPath,
  prepareWordDocumentOutputPath,
  resolveInputPathWithExtensions,
} from '../../utils/paths.js'

/**
 * 工作区操作：回答「当前工作区根在哪」「这条路径能不能读写」，并把输出路径准备好（补扩展名、挡覆盖、建父目录）。
 * 既有空间授权由根与宿主声明的保护路径共同决定，无需交互确认。
 */
export interface OfficeWorkspaceApi {
  /** 当前工作区根的绝对路径；空间没有可用根时抛错。 */
  rootPath(ctx: OfficeOperationContext): string
  /**
   * 把模型写的路径换成绝对路径：空间给了换算（`~` 展开到家目录、相对路径按系统工作区算）就用它，否则原样交回、
   * 之后相对工作区根解析。换出来的路径照样按根判；空的原样交回，由后面报「路径不能为空」。
   */
  userPath(ctx: OfficeOperationContext, path: string): string
  /** 准备输出路径：补齐/校验扩展名、按 overwrite 挡覆盖、建好父目录。 */
  prepareOutput(
    ctx: OfficeOperationContext,
    outputPath: string,
    extension: string,
    overwrite?: boolean
  ): Promise<OfficePreparedOutput>
  /** 准备 Word 输出路径；appendMode 命中已有文件时按追加处理，不要求 overwrite。 */
  prepareWordOutput(
    ctx: OfficeOperationContext,
    input: Pick<OfficeWordInput, 'outputPath' | 'overwrite' | 'appendMode'>
  ): Promise<OfficePreparedOutput & { append: boolean }>
  /** 解析输入路径：限制扩展名、确认文件存在，并保证真实路径仍在工作区内。 */
  resolveInput(
    ctx: OfficeOperationContext,
    inputPath: string,
    extensions: readonly string[]
  ): Promise<string>
}

export class OfficeWorkspace implements OfficeWorkspaceApi {
  public rootPath(ctx: OfficeOperationContext): string {
    return ctx.office.getRootPath()
  }

  public userPath(ctx: OfficeOperationContext, path: string): string {
    return ctx.office.resolvePath && !isBlank(path) ? ctx.office.resolvePath(path.trim()) : path
  }

  public async prepareOutput(
    ctx: OfficeOperationContext,
    outputPath: string,
    extension: string,
    overwrite?: boolean
  ): Promise<OfficePreparedOutput> {
    return prepareOfficeOutputPath(
      this.rootPath(ctx),
      this.userPath(ctx, outputPath),
      extension,
      overwrite,
      ctx.office.getProtectedPaths?.bind(ctx.office)
    )
  }

  public async prepareWordOutput(
    ctx: OfficeOperationContext,
    input: Pick<OfficeWordInput, 'outputPath' | 'overwrite' | 'appendMode'>
  ): Promise<OfficePreparedOutput & { append: boolean }> {
    return prepareWordDocumentOutputPath(
      this.rootPath(ctx),
      { ...input, outputPath: this.userPath(ctx, input.outputPath) },
      ctx.office.getProtectedPaths?.bind(ctx.office)
    )
  }

  public async resolveInput(
    ctx: OfficeOperationContext,
    inputPath: string,
    extensions: readonly string[]
  ): Promise<string> {
    return resolveInputPathWithExtensions(
      this.rootPath(ctx),
      this.userPath(ctx, inputPath),
      extensions
    )
  }
}

/** 整个进程共用的工作区操作。 */
export const officeWorkspace: OfficeWorkspaceApi = new OfficeWorkspace()
