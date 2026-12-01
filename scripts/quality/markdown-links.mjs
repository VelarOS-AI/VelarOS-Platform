import { existsSync, readFileSync } from 'node:fs'
import { dirname, extname, relative, resolve } from 'node:path'

/** 保留行号，移除代码围栏和 HTML 注释中的示例链接。 */
function prose(content) {
  return content
    .replace(/<!--[\s\S]*?-->/gu, (block) => block.replace(/[^\r\n]/gu, ' '))
    .replace(/^ {0,3}(\x60{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t\r]*$/gmu, (block) =>
      block.replace(/[^\r\n]/gu, ' ')
    )
}

/** 提取仓库 Markdown 采用的 ATX 标题和 GitHub 锚点。 */
export function markdownSections(content) {
  const headings = [...prose(content).matchAll(/^ {0,3}(#{1,6})[ \t]+(.+?)[ \t\r]*$/gmu)]
  const sections = new Map()
  for (const [index, heading] of headings.entries()) {
    const slug = heading[2]
      .replace(/[ \t]+#+$/u, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}_\- \t]/gu, '')
      .replace(/[ \t]/gu, '-')
    let anchor = slug
    for (let suffix = 1; sections.has(anchor); suffix += 1) anchor = slug + '-' + suffix
    const next = headings.slice(index + 1).find((item) => item[1].length <= heading[1].length)
    sections.set(anchor, content.slice(heading.index, next?.index))
  }
  return sections
}

/** 列出内联链接和引用式链接的定义目标。 */
export function markdownTargets(content) {
  const source = prose(content)
  const links = [
    ...source.matchAll(
      /!?\[[^\]\r\n]*\]\(\s*(<[^>\r\n]+>|(?:[^\s()]+|\([^()\r\n]*\))+)(?:[ \t]+["'][^"'\r\n]*["'])?\s*\)/gu
    ),
  ]
  links.push(...source.matchAll(/^ {0,3}\[[^\]\r\n]+\]:[ \t]*(<[^>\r\n]+>|[^\s]+)/gmu))
  return links.map((link) => ({
    target: link[1].replace(/^<|>$/gu, ''),
    line: source.slice(0, link.index).split('\n').length,
  }))
}

/** 核对本地链接的文件；按调用方范围核对 Markdown 目标锚点。 */
export function checkMarkdownLinks(root, files, { anchors = false } = {}) {
  const failures = []
  const sectionCache = new Map()
  for (const file of files) {
    const source = resolve(root, file)
    for (const { target, line } of markdownTargets(readFileSync(source, 'utf8'))) {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/)/iu.test(target)) continue
      const [pathname, fragment] = target.split('#', 2)
      let destination
      let anchor
      try {
        const diskPath = decodeURIComponent(pathname.split('?', 1)[0])
        destination = diskPath ? resolve(dirname(source), diskPath) : source
        anchor = decodeURIComponent(fragment ?? '')
      } catch {
        failures.push(relative(root, source) + ':' + line + ': invalid link (' + target + ')')
        continue
      }
      if (!existsSync(destination)) {
        failures.push(
          relative(root, source) + ':' + line + ': broken relative link (' + target + ')'
        )
      } else if (anchors && anchor && extname(destination).toLowerCase() === '.md') {
        if (!sectionCache.has(destination)) {
          sectionCache.set(destination, markdownSections(readFileSync(destination, 'utf8')))
        }
        if (!sectionCache.get(destination).has(anchor)) {
          failures.push(relative(root, source) + ':' + line + ': broken anchor (' + target + ')')
        }
      }
    }
  }
  return failures
}
