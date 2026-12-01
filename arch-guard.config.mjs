import { defineConfig, definePlugin } from '@velaros-ai/arch-guard'
import {
  createCodeStyleDefaults,
  forbidConsole,
  forbidRawTimers,
  forbidSwallowedErrors,
  requireChineseComments,
} from '@velaros-ai/arch-guard/checks/code-style'

// 只保留仓库确实依赖的源码约束；通用 lint 由 Biome 执行，模块边界由各架构门执行。
const platformCodeStyle = definePlugin({
  name: 'velaros-platform-code-style',
  checks: [forbidConsole, forbidRawTimers, forbidSwallowedErrors, requireChineseComments],
  defaults: createCodeStyleDefaults({
    helpers: { module: '@velaros-ai/core' },
    scope: {
      scanRoots: ['packages'],
      // 全部包的 src 都算运行时业务代码；非 src 目录已被下面的 excludePatterns 挡掉。
      runtimeRoots: ['packages/'],
      // Agent Lab 独立消费，沿用 arch-guard 的可移植库规则档。
      portableLibraryPrefixes: ['packages/agent-lab/'],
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
  }),
})

export default defineConfig({
  plugins: [platformCodeStyle],
  rules: {
    // 团队语言门：默认 warning 拦不住新增，本仓钉成 error；源码必须保持零错误。
    // 公开 API JSDoc 由规则自身按文档类型分档豁免。
    'code-style/require-chinese-comments': { severity: 'error' },
  },
  files: {
    // 只覆盖各包源码；dist / test / docs / scripts 由各自的门负责。
    roots: ['packages'],
    extensions: ['.ts', '.tsx'],
    excludePatterns: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
      '**/*.d.ts',
      '**/*.generated.*',
      '**/generated/**',
      '**/fixtures/**',
      '**/fixture/**',
      '**/mocks/**',
      '**/test/**',
      '**/tests/**',
      // 模块验收测试（人的领地，见 docs/architecture/module-ownership.md）与 test/ 同档，不套运行时规则。
      '**/spec/**',
      '**/__tests__/**',
      '**/examples/**',
      '**/scripts/**',
      '**/probes/**',
    ],
  },
})
