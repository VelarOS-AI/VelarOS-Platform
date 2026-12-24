/**
 * 引擎基础规则入口。语言级写法规则由 checks/code-style 导出，
 * Desktop 的完整规则集由本包根入口的 velarosPlugin 组装。
 */
export { crossFileDuplication, duplicationChecks } from './duplication/index.js'
