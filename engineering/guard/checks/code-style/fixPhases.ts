/**
 * {@link ViolationInput.fixPhase} 约定：与引擎 `applyFixes` 批次一致，**数值越小越先**；
 * 同一文件跨阶段会分轮重跑检查并重新解析 AST，同阶段内按源码偏移从大到小应用。
 *
 * 依赖关系靠后的阶段应更大，减少「一轮修完才发现还能再简一步」的抖动（runner 仍会多轮复跑直至稳定）。
 */
const CodeStyleFixPhase = {
  /** `typeof` / `Array.isArray` → `isObject` / `isArray` 等基底改写 */
  rawRuntimeTypeGuards: 0,
  /** **`expr != null`** / **`expr == null`**（宽松）→ **`isPresent`** / **`!isPresent`** */
  preferIsPresentLooseNullish: 6,
  /** `error instanceof Error ? error.message : String(error)` → `AppError.getMessage(error)` */
  preferAppErrorMessage: 7.5,
  /** `JSON.stringify(value, null, 2)` → `JSON.stringifyPretty(value)` */
  preferJsonStringifyPretty: 7.6,
  /** `Object.is(x, true/false)` / `readBoolean(record, key) !== true` → `isTrue(record?.key)` / `isFalse(record?.key)` */
  preferBooleanLiteralGuards: 37,
  /** JSX `data-*={cond ? 'true' : 'false'}` → `data-*={cond}` */
  preferBooleanDataAttribute: 38,
  /** JSX `cond ? <X /> : null` → `cond && <X />` */
  preferConditionalJsxAnd: 39,
  /** `cond ? true : false` / boolean literal return pair → 直接 boolean 表达式 */
  simplifyUselessBooleanConditional: 40,
} as const

export { CodeStyleFixPhase }
