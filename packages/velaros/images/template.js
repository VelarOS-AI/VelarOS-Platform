// velaros:images 的代码模版：日常最常用的几种写法，一段一个函数。只是示例——按你的需要改写、只取其中几行都行，不必照着写。
// view 只返回尺寸，图不在返回值里。view 成功表示已归档；下一帧看 attached/deferred 状态，已展示的图由结果租约保留，按需释放。materials.read 不会重新展示像素，要再看可按原路径 view。
import { read, view } from 'velaros:images'

// 单图用 runtime.materialStatus.userImages.attachmentId，多图用 overview.attachmentPrefix + 序号（从 1 开始）。
// 标注前用 const { data } = await read({ attachmentId })，再用 Buffer.from(data, 'base64') 取原图，不要打印 data。
// 看上传图用 view({files: [{attachmentId}]})，看细节加 original: true 或 region。

// 看一张图（截图、设计稿、报错截图）：返回值里只有尺寸；sent 比原图小就说明压过。
async function look(path = 'screenshot.png') {
  const [image] = (await view({ files: [{ path }] })).files
  return image
}

// 几张一起看（改之前、改之后）：看不了的那一张单独是失败（用 'error' in 分开），别的照常。
async function compare(paths = ['before.png', 'after.png']) {
  const { files } = await view({ files: paths.map((path) => ({ path })) })
  return files.map((file) => ('error' in file ? `${file.path}：${file.error.message}` : `${file.path}：${file.width}×${file.height}`))
}

// 压小之后看不清的地方，用 region 单独要那一块（按原图像素算）；原图的宽高在上一次 view 的结果里。
async function zoom(path = 'screenshot.png', width = 2880, height = 1800) {
  const topRight = { x: Math.floor(width / 2), y: 0, width: Math.ceil(width / 2), height: Math.ceil(height / 2) }
  return (await view({ files: [{ path, region: topRight }] })).files
}
