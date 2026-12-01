/** 稳定 JSON 的投影规则；签名调用者可要求循环引用直接报错。 */
export interface StableJsonOptions {
  /** 在每层对象中排除这些字段；数组元素保持原顺序。 */
  readonly omitKeys?: readonly string[]
  /** 为真时拒绝循环引用，避免不同数据被折叠为同一占位文本。 */
  readonly rejectCircular?: boolean
}
