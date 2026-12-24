// 用途：公共检查引擎由消费仓固定版本，工程包只负责规则装配与扫描约定。
import { relative } from 'node:path'
import { boundaryViolations } from './boundaries.mjs'

export function hostBoundaryPlugin({ defineCheck, definePlugin }, policy = {}) {
  return definePlugin({
    name: 'velaros-host-boundaries',
    checks: [
      defineCheck({
        id: 'host/process-boundaries',
        title: 'Host process boundaries',
        description: '检查宿主进程分层与公开依赖入口。',
        verifies: ['仓库内依赖不能跨越进程边界，运行时代码不能依赖工程工具。'],
        defaultSeverity: 'error',
        run({ context, report }) {
          for (const path of context.files.collect(['src'], new Set(['.ts', '.tsx']))) {
            const file = relative(context.rootDir, path).replaceAll('\\', '/')
            for (const error of boundaryViolations(file, context.cache.readSource(path), policy))
              report.add(error)
          }
        },
      }),
    ],
  })
}

export function codeStyleConfig(
  { defineConfig, definePlugin },
  { createCodeStyleDefaults },
  { name, checks, scope, perCheck }
) {
  const style = definePlugin({
    name,
    checks,
    defaults: createCodeStyleDefaults({ helpers: { module: '@velaros-ai/core' }, scope, perCheck }),
  })
  return defineConfig({
    plugins: [style],
    rules: { 'code-style/require-chinese-comments': { severity: 'error' } },
    files: {
      roots: scope.scanRoots,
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
}
