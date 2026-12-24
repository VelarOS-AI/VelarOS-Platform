// 用途：测量 Electron 构建产物。体积只作报告，缺失的入口或启动依赖仍报错。
import { readFile, readdir, stat } from 'node:fs/promises'
import { extname, join, normalize, relative, resolve } from 'node:path'

async function measureFiles(directory, extensions) {
  const sizes = new Map()
  async function visit(folder) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const file = join(folder, entry.name)
      if (entry.isDirectory()) await visit(file)
      else if (entry.isFile() && extensions.includes(extname(file))) {
        sizes.set(relative(directory, file), (await stat(file)).size)
      }
    }
  }
  await visit(directory)
  return sizes
}

function total(sizes, extension) {
  let bytes = 0
  for (const [name, size] of sizes) if (extname(name) === extension) bytes += size
  return bytes
}

function required(sizes, name) {
  if (!sizes.has(name)) throw new Error('Missing Electron build output: ' + name)
  return sizes.get(name)
}

/** 同一个脚本或样式可同时出现在 preload 和入口标签里，启动体积只计一次。 */
function startupPaths(html) {
  const files = new Set()
  for (const [, url] of html.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/giu)) {
    if (/^(?:[a-z][\w+.-]*:|\/\/)/iu.test(url)) continue
    const file = normalize(url.split(/[?#]/u)[0].replace(/^\//u, ''))
    if (['.js', '.css'].includes(extname(file))) files.add(file)
  }
  return files
}

export async function reportBundleSizes(directory, mainEntry, log = console.log) {
  const main = resolve(directory, 'main')
  const renderer = resolve(directory, 'renderer')
  const extension = extname(mainEntry)
  const [html, mainFiles, assets] = await Promise.all([
    readFile(join(renderer, 'index.html'), 'utf8'),
    measureFiles(main, [extension]),
    measureFiles(renderer, ['.js', '.css']),
  ])
  let rendererStartup = 0
  for (const file of startupPaths(html)) rendererStartup += required(assets, file)
  let rendererLargestAsset = 0
  for (const bytes of assets.values()) rendererLargestAsset = Math.max(rendererLargestAsset, bytes)
  const metrics = {
    mainEntry: required(mainFiles, mainEntry),
    mainJavaScript: total(mainFiles, extension),
    rendererStartup,
    rendererJavaScript: total(assets, '.js'),
    rendererStyles: total(assets, '.css'),
    rendererLargestAsset,
  }
  for (const [name, bytes] of Object.entries(metrics))
    log(`${name}: ${(bytes / 1_000_000).toFixed(2)} MB`)
  return metrics
}
