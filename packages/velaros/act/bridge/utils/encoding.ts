import { isString } from '@velaros-ai/core'
import type { ModelImage, ModelTurnRequest } from '@velaros-ai/kernel'
import { modelRequestEncoder } from '@velaros-ai/kernel'

/** 网页只有用户消息口：完整保留中立指令、历史角色和响应合同，图像另走真实上传。 */
export function encodeExternalModelPrompt(request: ModelTurnRequest) {
  const images: { image: string; mediaType: string }[] = []
  const messages = modelRequestEncoder.messages(request).map((message) => {
    if (isString(message.content)) return message
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== 'image') return part
        images.push(part)
        return { type: 'image', mediaType: part.mediaType, attachment: images.length }
      }),
    }
  })
  const prompt = JSON.stringify({
    instructions: request.instructions,
    messages,
    response: modelRequestEncoder.response(request),
  })
  return { prompt, images }
}

/** 将正式编码器的内联图像转换成宿主上传的附件。 */
export function externalModelImage(part: { image: string; mediaType: string }): ModelImage {
  return {
    type: 'image-data',
    mediaType: part.mediaType,
    label: '模型请求附件',
    data: part.image.slice(part.image.indexOf(',') + 1),
  }
}
