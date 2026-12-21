/**
 * 约定的常量表（对外合同的一部分）：`velaros:memory` 的四个类别与公开上限。
 * 上限直接被入参核对引用，也是模型在声明里看到的数字（两边一致由验收核对）。
 * 不 import 任何东西、不用 Node 专属类型，整个文件随 `./memory/contracts` 入口出单元。
 */

/** 记忆的四个类别：user 用户、feedback 反馈、work 工作、reference 参考。 */
export const MemoryTypes = Object.freeze(['user', 'feedback', 'work', 'reference'] as const)

/** `velaros:memory` 对外承诺的上限。 */
export const MemoryLimits = Object.freeze({
  /** id 最多几个字符：id 就是文件名。 */
  idChars: 64,
  /** 标题最多几个字符。 */
  titleChars: 100,
  /** 描述（进索引的那一句）最多几个字符。 */
  descriptionChars: 200,
  /** 正文最多几个字符。 */
  contentChars: 20_000,
  /** 一条最多几个标签。 */
  tagCount: 8,
  /** 一个标签最多几个字符。 */
  tagChars: 32,
})

/** 本地自动约定过期即停止召回，分批回收正文。 */
export const ConventionLimits = Object.freeze({
  /** 预留超过后台作业总时限仍未结算时，允许新尝试接管。 */
  reservationMs: 30_000,
  /** 半年后停止自动召回。 */
  lifetimeMs: 15_552_000_000,
  /** 单次维护最多回收的自动条数。 */
  reclaimBatch: 8,
})
