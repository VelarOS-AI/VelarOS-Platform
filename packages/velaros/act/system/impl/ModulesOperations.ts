/**
 * 能力发现（`velaros:system` 的 modules 成员，模块身份 `velaros:modules`）的操作：`ModulesOperations` 与整个进程唯一的 `modulesOperations`。
 * 接口 `ModulesOperationsApi` 在本文件的类上方。三个操作只查取消，再交给调用上下文里已按本会话授权筛过的目录。
 */

import type { ModulesOperationContext } from '../contract/requires.js'
import type {
  SystemModuleDescribeInput,
  SystemModuleDescription,
  SystemModulePage,
  SystemModuleQuery,
  SystemOperationPage,
  SystemOperationQuery,
} from '../types/modules.js'

/**
 * @AgentView
 * 能力发现：只列本会话真能 import 的模块，列出来的直接 import，不用申请；列不出来的这个会话装不上，换现有的能力做，或者在回复里说明缺什么。
 * 拿不准某个模块怎么用时 describe 它，把 declarations 或 template 用 output 交出来再看。
 */
export interface ModulesOperationsApi {
  /** @AgentView 分页列出模块，可按 space 只看系统成员或业务能力。
   * @OperationEffect none
   */
  list(input: Optional<SystemModuleQuery>, ctx: ModulesOperationContext): Promise<SystemModulePage>
  /** @AgentView 按 query 查操作。指定公开包 module 和精确方法名时优先返回参数指南 inputGuide。limit 默认 5、最多 20。
   * @OperationEffect none
   */
  search(input: SystemOperationQuery, ctx: ModulesOperationContext): Promise<SystemOperationPage>
  /** @AgentView 读模块或指定导出的合同；exports 可同次读取多个导出及去重的依赖类型，系统方法用成员.方法。
   * @OperationEffect none
   */
  describe(
    input: SystemModuleDescribeInput,
    ctx: ModulesOperationContext
  ): Promise<SystemModuleDescription>
}

export class ModulesOperations implements ModulesOperationsApi {
  public async list(
    input: Optional<SystemModuleQuery>,
    ctx: ModulesOperationContext
  ): Promise<SystemModulePage> {
    ctx.abortSignal.throwIfAborted()
    return ctx.catalog.list(input ?? {})
  }

  public async search(
    input: SystemOperationQuery,
    ctx: ModulesOperationContext
  ): Promise<SystemOperationPage> {
    ctx.abortSignal.throwIfAborted()
    return ctx.catalog.search(input)
  }

  public async describe(
    input: SystemModuleDescribeInput,
    ctx: ModulesOperationContext
  ): Promise<SystemModuleDescription> {
    ctx.abortSignal.throwIfAborted()
    return ctx.catalog.describe(input)
  }
}

/** 整个进程只有一份的发现操作；装配时把本会话的目录塞进每次调用的上下文。 */
export const modulesOperations: ModulesOperationsApi = new ModulesOperations()
