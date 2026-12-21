/**
 * 可移植数据：`velaros:images` 的入参与结果。只从常量表 import type，不带函数、不用 Node 类型，浏览器和渲染进程都能用；
 * 从 `@velaros-ai/velaros/images/contracts` 取。
 */

/** 上传原图与可选预览；浏览器不支持缩图时只返回原图。 */
export interface ImageUploadPrepared {
  readonly data: string
  readonly preview?: { data: string; mediaType: string }
}

/** @AgentView 当前任务的上传图片，使用 userImages.attachmentId 或 materials.list({kind:'image'}) 返回的 ref.id。 */
export interface ImageReadInput {
  attachmentId: string
}

/** @AgentView 上传原图。在程序内把 data 按 base64 解码，勿输出整段 data。 */
export interface ImageReadResult {
  mediaType: string
  data: string
}

/** @AgentView 图上的一块，按原图的像素算。 */
export interface ImageRegion {
  x: number
  y: number
  width: number
  height: number
}

/**
 * @AgentView
 * 一张图片。给 region 就只看那一块（超出图的部分会收进来）。
 * 大图会被压小再给你；压完看不清的地方，拿 region 把那一块单独要来看。
 */
export interface ImageViewItem {
  /** 项目或宿主空间内的文件路径；与 attachmentId 二选一。 */
  path?: string
  /** 当前任务上传图片的归档 ID；默认取预览，与 path 二选一。 */
  attachmentId?: string
  /** 只用于 attachmentId；取归档原图。附带 region 时按原图像素裁剪。 */
  original?: boolean
  region?: ImageRegion
}

/** @AgentView 一批最多 10 张，单个图片文件最大 20 MB（再大的先用命令缩小）。 */
export interface ImageViewInput {
  files: ImageViewItem[]
}

/** @AgentView width、height 是原图的尺寸；sent 是实际给你看的尺寸，比原图（或 region）小就说明压过。 */
export interface ImageResult {
  path: string
  mediaType: string
  width: number
  height: number
  sent: {
    width: number
    height: number
  }
}

/**
 * @AgentView
 * 一批里某张图看不了：只有它这一项是失败，其余照常；全部失败时整个调用才报错。path 照传入的原样。
 * 它和成功那支**没有判别字段**，用 `'error' in file` 分开（`file.error` 在联合上取不到）。
 */
export interface ImageFailure {
  path: string
  error: {
    code: string
    message: string
  }
}

/**
 * @AgentView
 * files 与入参的 files 一一对应。**图片本身不在这里**：调用 view 把图归档等待交付，
 * 程序跑完之后，帧里的 attached 状态才代表图片实际交付；deferred 没有交付，不能声称已看。
 * 图片随结果租约进入后续帧；分批查看时先用 materials.release 释放旧结果，再按原路径 view 下一批。
 */
export interface ImageViewResult {
  files: Array<ImageResult | ImageFailure>
}
