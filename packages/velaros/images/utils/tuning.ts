/**
 * 包内可调参数：都是取舍，没有唯一正确的值；要调就改这一个文件，全包跟着变。
 * 对外承诺的上限不在这里，在 `contract/constants.ts`。
 */

/** 看图的可调参数，按用途分组。 */
export const ImageTuning = Object.freeze({
  /** 一共最多请宿主压几次（含第一次）：每次还超 base64 上限，就把长边收一截再请。 */
  shrinkAttempts: 4,
  /** 每次重试把长边收到上一次的多少。 */
  shrinkFactor: 0.7,
  /** PNG 像素流校验允许解压的总字节数，覆盖 8K UHD 16 位 RGBA。 */
  pngRasterCheckBytes: 256 * 1024 * 1024,
  /** 本机看图端口在 macOS 上调系统自带的 sips 裁图缩图（LocalImagePort）。 */
  sips: Object.freeze({
    /** 一次 sips 调用的超时毫秒数。 */
    timeoutMs: 2_000,
    /** 一次 sips 调用最多收多少字节的输出。 */
    outputBytes: 8 * 1024 * 1024,
  }),
})
/** 模型预览保留清晰度，编码时限制单次函数参数量。 */
export const ImageUploadTuning = Object.freeze({
  /** 预览图长边的像素上限。 */
  edge: 1600,
  /** WebP 有损编码的质量系数，范围为零到一。 */
  quality: 0.84,
  /** Base64 转换时一个字符块最多读取的字节数。 */
  encodeChunk: 8192,
})
