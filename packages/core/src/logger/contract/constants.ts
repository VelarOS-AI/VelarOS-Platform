/** 日志产生的标准错误码。 */
export const LoggerErrorCodes = Object.freeze({
  failure: 'LOG_FAILURE',
  assertion: 'LOG_ASSERTION',
} as const)

/** 已发布的文件输出端关闭错误文案。 */
export const FileLogTransportClosedMessage = 'File log transport is closed.' as const
