import { AppError } from '@velaros-ai/core/error'
import { LoggerErrorCodes } from '../contract/constants.js'

import type { ErrorCode } from '@velaros-ai/core/error'
import type { LogErrorOptions } from '../types/logging.js'

export class LogError extends AppError {
  readonly scope: string

  constructor(
    scope: string,
    message: string,
    options: LogErrorOptions = {},
    fallbackCode: ErrorCode = LoggerErrorCodes.failure
  ) {
    // context 由 AppError 持有（`LogContext` 与 `ErrorContext` 同形），此处不再复制第二份。
    super(
      options.code ?? fallbackCode,
      `[${scope}] ${message}`,
      options.cause,
      options.context ?? {}
    )
    this.name = 'LogError'
    this.scope = scope
  }
}
