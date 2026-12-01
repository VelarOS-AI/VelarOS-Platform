/** 外部命令原语：MarkItDown 命令行、LibreOffice 的候选命令名。 */

import type { MarkItDownLaunchSpec, OfficeNativeCommand } from '../types/office.js'

/** 组装 MarkItDown 的原生命令；给了输出路径就让它直接写文件。 */
export function buildMarkItDownCommand(input: {
  launch: MarkItDownLaunchSpec
  inputPath: string
  outputPath?: string
}): OfficeNativeCommand {
  return {
    file: input.launch.command,
    args: [input.inputPath, ...(input.outputPath ? ['-o', input.outputPath] : [])],
  }
}

/** LibreOffice 的候选命令名，按优先级排列；最后一个是 macOS 上 App 包里的可执行文件。 */
export function libreOfficeCommandCandidates(): string[] {
  return ['soffice', 'libreoffice', '/Applications/LibreOffice.app/Contents/MacOS/soffice']
}
