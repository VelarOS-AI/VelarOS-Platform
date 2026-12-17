import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** 会话工作区脚本目录里的项目工具入口（相对会话执行目录）。 */
export const ProjectToolsFileName = 'scripts/project-tools.js'

/** 内置 project-tools.js 源码（单一真源为随包发布的静态资源）。 */
export const ProjectToolsSource = readFileSync(
  fileURLToPath(new URL('../../resources/scripts/project-tools.js', import.meta.url)),
  'utf8'
)

