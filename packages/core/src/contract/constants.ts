/** 已发布的文件加密和请求超时错误文案。 */
export const CoreErrorMessages = Object.freeze({
  secretPrefixRequired: 'Secret payload prefix is required',
  invalidSecretPayload: 'Invalid encrypted payload',
  invalidSecretKey: 'Invalid local secret key',
  invalidFetchTimeout: 'Fetch timeout must be a finite non-negative number',
} as const)

/** 可作为条件输入的类型守卫名称。 */
export const VelarosRuntimeTypeGuardNames = Object.freeze([
  'isNull',
  'isNotNull',
  'isUndefined',
  'isNotUndefined',
  'isPresent',
  'isBoolean',
  'isTrue',
  'isFalse',
  'isString',
  'isNonBlankString',
  'isNumber',
  'isPositiveNumber',
  'isFiniteNumber',
  'isFunction',
  'isBigInt',
  'isSymbol',
  'isObject',
  'isRecord',
  'isPlainObject',
  'isArray',
  'isNonEmptyArray',
] as const)
