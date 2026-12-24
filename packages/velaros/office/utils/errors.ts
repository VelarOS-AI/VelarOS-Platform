/**
 * 失败拼成带专属码的错误：写之前就停下的那些（入参、路径、缺转换器、MarkItDown 不可用）标成没有写入；
 * 命令失败或没有产出另算，那时可能已经写过东西（LaTeX 的 .tex）。
 * message 是写给模型看的：缺什么、为什么要它、命令输出的结尾——程序只看得到 code 与 message，要它知道的都写在这里。
 */

import { isNonBlankString, truncate } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'

import { type OfficeErrorCode, OfficeErrorCodes } from '../contract/constants.js'
import type { OfficeSystemCommandResult } from '../types/office.js'

import { OfficeTuning } from './tuning.js'

/**
 * 写之前就停下的失败：入参不对、路径越界、目标已在、输入不在、缺转换器……产物一个字节都还没写。
 * 标上「一处都没写」（`executionOutcome: 'not-applied'`），运行时据此记成没有效果，不报效果未知。
 */
export function officeError(code: OfficeErrorCode | 'VALIDATION', message: string): AppError {
  return new AppError(code, message, undefined, { executionOutcome: 'not-applied' })
}

/** 目标冲突只报告事实和受用户授权约束的恢复选择。 */
export function officeOutputExistsError(path: string): AppError {
  return officeError(
    OfficeErrorCodes.outputExists,
    `目标已存在，原文件已保留。只有用户明确授权后才能修改这个已有文件。可另存时选择未占用路径，否则报告冲突并询问。目标：${JSON.stringify(path)}`
  )
}

/** 预览解析失败只代表未完成核验，保留原因和原文件。 */
export function officePreviewReadError(path: string, cause: unknown): AppError {
  const error = AppError.from(cause, 'OPERATION_FAILED')
  return new AppError(
    error.code,
    `无法核验此文件，预览未修改原件。请如实报告核验失败；只有用户明确要求修复时才处理原件。路径：${JSON.stringify(truncate(path, 180))}。原因：${truncate(error.message, 360)}`,
    error,
    { ...error.context, executionOutcome: 'not-applied' }
  )
}

/** 本机缺某个外部命令：说清缺哪个、为什么要它，并请模型如实告诉用户，不要自己去装。 */
export function converterMissingError(command: string, purpose: string): AppError {
  return officeError(
    OfficeErrorCodes.converterMissing,
    `本机没找到 ${command}：${purpose}。请如实告诉用户需要先装好它，不要自己去装依赖。`
  )
}

/** MarkItDown 没装或被用户停用：toMarkdown 做不了，PDF 可以改用 readPdf、Office 文档可以改用 preview。 */
export function markItDownUnavailableError(): AppError {
  return officeError(
    OfficeErrorCodes.markItDownUnavailable,
    '没找到 MarkItDown（没装，或在设置里停用了），toMarkdown 做不了。PDF 可以改用 readPdf 读文字，Word、PowerPoint、Excel 可以改用 preview；要装请用户在插件市场里装。'
  )
}

/** 外部命令失败：写明是超时、取消还是退出码不对，再附上输出的结尾，照着改了再试。 */
export function conversionFailedError(
  operation: string,
  result: OfficeSystemCommandResult,
  note = ''
): AppError {
  const log = commandLogTail(result)
  return new AppError(
    OfficeErrorCodes.conversionFailed,
    `${operation}失败（${describeCommandEnding(result)}）${note}${isNonBlankString(log) ? `。输出的结尾：\n${log}` : '，命令没有输出。'}`
  )
}

/** 外部命令跑完了、却没有产出预期的文件。 */
export function missingOutputError(operation: string, expected: string): AppError {
  return new AppError(
    OfficeErrorCodes.conversionFailed,
    `${operation}的命令跑完了，却没有生成 ${expected}。`
  )
}

/** 命令是怎么结束的：超时、被取消，还是退出码不为零。 */
function describeCommandEnding(result: OfficeSystemCommandResult): string {
  if (result.timedOut) return '超时'
  if (result.aborted) return '被取消'
  return `退出码 ${result.exitCode ?? '未知'}`
}

/** 命令输出的结尾：stdout 与 stderr 接在一起，只留最后一段。 */
function commandLogTail(result: OfficeSystemCommandResult): string {
  return [result.stdout, result.stderr]
    .filter(isNonBlankString)
    .join('\n')
    .slice(-OfficeTuning.command.failureLogChars)
    .trim()
}
