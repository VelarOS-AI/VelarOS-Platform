/** 已发布的文件加密和请求超时错误文案。 */
export const CoreErrorMessages = Object.freeze({
  secretPrefixRequired: 'Secret payload prefix is required',
  invalidSecretPayload: 'Invalid encrypted payload',
  invalidSecretKey: 'Invalid local secret key',
  invalidFetchTimeout: 'Fetch timeout must be a finite non-negative number',
} as const)

/** Core 的 Node 进程控制入口读取的系统环境变量。 */
export const CoreEnvironmentVariables = Object.freeze({
  systemRoot: { name: 'SystemRoot', purpose: 'Windows 系统工具所在的系统目录。' },
})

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
