/** Core 各原语的缺省参数。 */
export const CoreTuning = Object.freeze({
  /** JSON 缩进使用的空格数。 */
  jsonIndent: 2,
  /** 行差异默认允许的最大输入行数。 */
  diffMaxLines: 2000,
  /** 行差异的默认上下文行数。 */
  diffContextLines: 3,
  /** 独占创建文件的缺省权限。 */
  privateFileMode: 0o600,
  /** 跟随悬空符号链接的最大次数。 */
  danglingLinkHops: 40,
})
