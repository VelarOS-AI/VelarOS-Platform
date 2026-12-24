import * as engine from './engineering/guard/index.ts'
import { codeStyleConfig } from './engineering/lib/archGuard.mjs'
import {
  createCodeStyleDefaults,
  forbidConsole,
  forbidRawTimers,
  forbidSwallowedErrors,
  requireChineseComments,
} from './engineering/guard/checks/code-style/index.ts'

export default codeStyleConfig(
  engine,
  { createCodeStyleDefaults },
  {
    name: 'velaros-platform-code-style',
    checks: [forbidConsole, forbidRawTimers, forbidSwallowedErrors, requireChineseComments],

    scope: {
      scanRoots: ['packages'],
      // 全部包的 src 都算运行时业务代码；非 src 目录已被下面的 excludePatterns 挡掉。
      runtimeRoots: ['packages/'],
    },
    perCheck: {
      'code-style/forbid-console': {
        // 日志管线的终端输出实现需要直接访问 console。
        allowFiles: [
          'packages/core/src/logger/impl/ConsoleStreamGuard.ts',
          'packages/core/src/logger/impl/LogRuntime.ts',
        ],
      },
      'code-style/forbid-raw-timers': {
        allowFiles: [
          'packages/core/src/impl/TimerScope.ts',
          'packages/core/src/utils/io/timer-host.ts',
        ],
      },
    },
  }
)
