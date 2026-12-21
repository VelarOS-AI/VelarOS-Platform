import { OfficeTuning } from '../tuning.js'

/** 保留原来的行界与英文词界。中文两端对齐和逐字绘制都可能在字间制造空格。 */
export function pdfPageText(items: readonly { str?: string; hasEOL?: boolean }[]): string {
  return items
    .map((item) => (item.str ?? '') + (item.hasEOL ? '\n' : ' '))
    .join('')
    .replace(/[ \t\u00a0]+/gu, ' ')
    .replace(/ *\n */gu, '\n')
    .replace(
      /([\p{Script=Han}，。！？；：、（《「『]) (?=[\p{Script=Han}，。！？；：、）》」』])/gu,
      '$1'
    )
    .trim()
}

/** 数字页码、项目符号和私用区字符都不能证明提取到了可读正文。 */
export function pdfNeedsVisualCheck(text: string): boolean {
  return (
    /[\uFFFD\uE000-\uF8FF]/u.test(text) ||
    (text.match(/\p{L}/gu)?.length ?? 0) < OfficeTuning.pdf.sparseLetters
  )
}
