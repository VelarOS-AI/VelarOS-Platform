import type { ContextRef, ContextRuntime } from '@velaros-ai/context'
import { ModelImageLimits, modelRequestEncoder } from '@velaros-ai/kernel'

import type { ActImageUpload } from '../types/act.js'

/** 接收用户上传的原图与预览，为同一输入发布一份有序目录。 */
export interface UserImageUploadsApi {
  /** 在写入原图或用户输入前核对整组数据。 */
  validate(images: readonly ActImageUpload[]): void
  /** 写入原图和预览，所有图片就绪后发布目录。 */
  archive(
    context: ContextRuntime,
    source: ContextRef,
    images: readonly ActImageUpload[],
    signal: AbortSignal
  ): Promise<void>
}

/** 图片逐张归档，批次目录最后发布，取消或写入失败的半批不会进入模型视图。 */
class UserImageUploads implements UserImageUploadsApi {
  public validate(images: readonly ActImageUpload[]): void {
    modelRequestEncoder.validateUserImages(images)
    for (const { preview, ...image } of images)
      modelRequestEncoder.messages({
        instructions: '',
        materials: [],
        images: [{ ...image, ...preview }],
        mode: 'work',
        response: { type: 'text' },
        outputTokens: 1,
      })
  }

  public async archive(
    context: ContextRuntime,
    source: ContextRef,
    images: readonly ActImageUpload[],
    signal: AbortSignal
  ): Promise<void> {
    if (!images.length) return
    const entries: Array<{ ref: ContextRef; label: string }> = []
    for (const [index, { preview, ...image }] of images.entries()) {
      const originals: ContextRef[] = []
      if (preview) {
        for (let offset = 0; offset < image.data.length; offset += ModelImageLimits.imageBytes) {
          const part = await context.append(
            {
              kind: 'audit',
              title: 'user:image-original',
              body: image.data.slice(offset, offset + ModelImageLimits.imageBytes),
              sources: [source],
            },
            signal
          )
          originals.push(part.ref)
        }
      }
      const archive = {
        image: {
          ...image,
          ...preview,
          label: `${index + 1}. ${image.label.slice(0, 3994)}`,
          origin: 'user',
        },
        originalMediaType: image.mediaType,
        originals,
      }
      const record = await context.append(
        {
          kind: 'audit',
          title: 'user:image',
          body: JSON.stringify(archive),
          sources: [source],
        },
        signal
      )
      entries.push({ ref: record.ref, label: image.label })
    }
    await context.append(
      {
        kind: 'audit',
        title: 'user:image-batch',
        body: JSON.stringify(entries),
        sources: [source],
      },
      signal
    )
  }
}

export const userImageUploads: UserImageUploadsApi = new UserImageUploads()
