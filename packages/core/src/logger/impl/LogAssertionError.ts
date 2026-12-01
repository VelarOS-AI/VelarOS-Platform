import { LoggerErrorCodes } from '../contract/constants.js'
import type { LogErrorOptions } from '../types/logging.js'
import { LogError } from './LogError.js'

export class LogAssertionError extends LogError {
  constructor(scope: string, message: string, options: LogErrorOptions = {}) {
    super(scope, message, options, LoggerErrorCodes.assertion)
    this.name = 'LogAssertionError'
  }
}
