/**
 * 在对话里展示可筛选的图表、可展开的结构图或可调参数的小工具。交互用页面内的 JavaScript 即时更新；
 * 用户主动提交后续问题时才调用 sendPrompt(text)。
 */
declare module 'velaros:widget' {
  /** 显示一个小部件，立即返回，不等用户操作。同一轮修正已显示的小部件时，沿用首次展示的 key 原位更新。要保留之前的卡片时，用不同的 key 或省略 key 新增。
   */
  export function show(input: WidgetRequest): Promise<null>

  /**
   * 要显示的小部件：title 是给用户看的标题，1 到 200 个字符；code 是一段 HTML 片段（依次写 style、内容、script，
   * 不写 doctype、html、head、body）或以 <svg 开头的 SVG，1 到 120000 个字符；height 是初始高度，像素，120 到 900，缺省 400。
   * key 是可选的同轮展示键，去除首尾空白后 1 到 64 个字符。修正同一张卡时沿用 key，保留两张时使用不同的 key 或省略 key。
   */
  interface WidgetRequest {
    readonly title: string
    readonly code: string
    readonly height?: number
    readonly key?: string
  }
}
