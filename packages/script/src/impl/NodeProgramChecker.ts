import type { CodeProgramCheckResult, GrantedModule } from '../types/script.js'
import { checkNodeSource, diagnoseNodeEntry } from '../utils/compiler.js'

import type { CodeProgramCheckerApi } from './CodeProgramChecker.js'

/** 标准 JS 语法检查遵守共享程序检查合同。 */
export interface NodeProgramCheckerApi extends CodeProgramCheckerApi {}

/** 真实 Node 负责链接和运行；这里只检查本轮 JS 语法。 */
class NodeProgramChecker implements NodeProgramCheckerApi {
  public check(input: {
    source: string
    language?: 'node' | 'python'
    granted: readonly GrantedModule[]
    modules?: Readonly<Record<string, string>>
  }): CodeProgramCheckResult {
    // Python 由已批准的解释器编译，不能用 TypeScript 解析或在审批前启动进程。
    if (input.language === 'python') return { ok: true }
    return checkNodeSource(input.source, diagnoseNodeEntry)
  }

  public missingModules(): string[] {
    return []
  }

  public typecheck(input: {
    source: string
    language?: 'node' | 'python'
    granted: readonly GrantedModule[]
  }): CodeProgramCheckResult {
    return this.check(input)
  }
}

/** Node 入口复用的无副作用语法检查器。 */
export const nodeProgramChecker: CodeProgramCheckerApi = new NodeProgramChecker()
