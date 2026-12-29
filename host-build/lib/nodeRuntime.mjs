import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { installedPackage } from './archive.mjs'
const SourceOnly = /(?:\.map|\.tsx|(?<!\.d)\.ts|(?<!\.d)\.[cm]ts|\.tsbuildinfo)$/iu
const TrailingSourceMap =
  /(?:^|\n)\s*\/\/[#@]\s*sourceMappingURL\s*=[^\r\n]*(?:\r?\n)?$|\/\*[#@]\s*sourceMappingURL\s*=.*?\*\/\s*$/u

/** 分发保留运行代码、原包说明和类型声明；去除已排除 map 文件的尾部引用。 */
async function normalizePackageFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) await normalizePackageFiles(path)
    else if (/\.[cm]?js$/iu.test(entry.name)) {
      const source = await readFile(path, 'utf8')
      const normalized = source.replace(TrailingSourceMap, '\n')
      if (source !== normalized) await writeFile(path, normalized)
    }
  }
}

export async function inventory(root, directory = root, executables = []) {
  const files = {}
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) Object.assign(files, await inventory(root, path, executables))
    else {
      assert(entry.isFile(), `默认 Node 环境不能包含链接或特殊文件：${path}`)
      const key = relative(root, path).replaceAll('\\', '/')
      if (key === 'manifest.json') continue
      assert(!SourceOnly.test(key), `默认 Node 环境包含开发源码或 map：${key}`)
      if (process.platform !== 'win32' && (await stat(path)).mode & 0o111) executables.push(key)
      files[key] = createHash('sha256')
        .update(await readFile(path))
        .digest('hex')
    }
  }
  return files
}

/** 按实际安装版本复制闭包；嵌套 node_modules 保持不同版本，不在发布时重新解析或联网安装。 */
export async function prepareNodeRuntimePackages(
  repository,
  destination,
  { defaults, extra = [], serialize }
) {
  await mkdir(destination)
  const script = installedPackage('@velaros-ai/velaros', repository)
  const versions = {}
  const copy = async (name, parent, targetParent, ancestors = new Map()) => {
    const record = installedPackage(name, parent)
    if (ancestors.get(name) === record.root) return
    const target = join(targetParent, 'node_modules', name)
    const declared = record.manifest.bundleDependencies ?? record.manifest.bundledDependencies
    const bundled = Array.isArray(declared) ? declared : []
    await cp(record.root, target, {
      recursive: true,
      dereference: true,
      filter: (source) => {
        const path = relative(record.root, source)
        return (
          !path
            .split(/[\\/]/u)
            .some((part) =>
              [
                '.git',
                '.gitkeep',
                '.DS_Store',
                ...(bundled.length ? [] : ['node_modules']),
              ].includes(part)
            ) && !SourceOnly.test(path)
        )
      },
    })
    const branch = new Map(ancestors).set(name, record.root)
    const optional = Object.keys(record.manifest.optionalDependencies ?? {})
    const required = new Set([
      ...Object.keys(record.manifest.dependencies ?? {}).filter((name) => !optional.includes(name)),
      ...Object.keys(record.manifest.peerDependencies ?? {}).filter(
        (name) => !record.manifest.peerDependenciesMeta?.[name]?.optional
      ),
    ])
    for (const dependency of required)
      if (!bundled.includes(dependency)) await copy(dependency, record.root, target, branch)
    for (const dependency of optional) {
      if (bundled.includes(dependency)) continue
      const candidate = installedPackage(dependency, record.root, true)
      if (!candidate) continue
      const matches = (values, actual) =>
        !values ||
        (!values.includes(`!${actual}`) &&
          (!values.some((value) => !value.startsWith('!')) || values.includes(actual)))
      if (
        matches(candidate.manifest.os, process.platform) &&
        matches(candidate.manifest.cpu, process.arch)
      )
        await copy(dependency, record.root, target, branch)
    }
    return record.manifest.version
  }
  for (const name of defaults.filter((name) => !extra.includes(name)))
    versions[name] = await copy(name, script.root, destination)
  for (const name of new Set(extra)) versions[name] = await copy(name, repository, destination)
  const installers = { npm: await copy('npm', repository, destination) }
  await normalizePackageFiles(destination)
  await writeFile(
    join(destination, 'package.json'),
    JSON.stringify(
      {
        name: 'velaros-node-runtime',
        private: true,
        type: 'module',
        dependencies: { ...versions, ...installers },
      },
      null,
      2
    )
  )
  const executables = []
  const files = await inventory(destination, destination, executables)
  const manifest = { packages: versions, installers, files }
  await writeFile(
    join(destination, 'manifest.json'),
    serialize
      ? serialize({ ...manifest, skills: {}, executables: executables.sort() })
      : JSON.stringify(manifest, null, 2)
  )
}

/** 所有目标平台先核对资源清单；跨平台产物也不能跳过字节验证。 */
export async function assertNodeRuntimePackageFiles(directory, packages) {
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'))
  assert.deepEqual(Object.keys(manifest.packages).sort(), [...new Set(packages)].sort())
  const actual = await inventory(directory)
  const differences = [...new Set([...Object.keys(manifest.files), ...Object.keys(actual)])].filter(
    (file) => actual[file] !== manifest.files[file]
  )
  assert.equal(
    differences.length,
    0,
    `默认 Node 环境的文件缺失、增加或被改动（${differences.length} 项）：${differences.slice(0, 12).join(', ')}`
  )
  for (const [name, version] of Object.entries(manifest.packages)) {
    const installed = JSON.parse(
      await readFile(join(directory, 'node_modules', name, 'package.json'), 'utf8')
    )
    assert.equal(installed.name, name)
    assert.equal(installed.version, version)
  }
  assert.deepEqual(Object.keys(manifest.installers), ['npm'])
  // 运行时按根依赖声明筛选模型可见的包，字节正确也不能漏掉声明。
  const root = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  assert.deepEqual(
    root.dependencies,
    { ...manifest.packages, ...manifest.installers },
    'Node runtime dependencies do not match the packaged inventory'
  )
  return manifest
}
