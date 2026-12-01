import { sha256Hex } from '@velaros-ai/core'

/** 使用标准 Web Crypto 计算请求指纹，不引入 Node 专用依赖。 */
export async function shortHash(text: string): Promise<string> {
  return (await sha256Hex(text)).slice(0, 16)
}
