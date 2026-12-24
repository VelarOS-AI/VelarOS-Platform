import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
const HostRuntime = '@velaros-ai/host-runtime'
const platformSnapshotDirectory = 'build/runtime-packages'
export async function verifyArchive(file, entry) {
  if (!(await lstat(file)).isFile())
    throw new Error(`Snapshot must be a regular archive: ${entry.name}`)
  const bytes = await readFile(file)
  if (
    bytes.length !== entry.sizeBytes ||
    createHash('sha256').update(bytes).digest('hex') !== entry.sha256 ||
    `sha512-${createHash('sha512').update(bytes).digest('base64')}` !== entry.integrity
  )
    throw new Error(`Platform snapshot integrity mismatch: ${entry.name}`)
  const manifest = JSON.parse(
    execFileSync('tar', ['-xOf', path.basename(file), 'package/package.json'], {
      cwd: path.dirname(file),
      encoding: 'utf8',
    })
  )
  if (['overrides', 'resolutions'].some((field) => Object.hasOwn(manifest, field)))
    throw new Error(
      `Formal snapshot archive must not contain overrides or resolutions: ${entry.name}`
    )
  if (manifest.name !== entry.name || manifest.version !== entry.version) {
    throw new Error(`Platform snapshot package identity mismatch: ${entry.name}`)
  }
  return manifest
}

export async function verifyInstalledPlatformPackages(
  root,
  snapshot,
  { product, ipcPackage = false }
) {
  const verified = new Set()
  if (!['desktop', 'workbench'].includes(product)) throw new Error('Unknown host')
  const modules = await realpath(path.join(root, 'node_modules'))
  const base = '@velaros-ai/velaros'
  const capabilities = '@velaros-ai/capabilities'
  const resolve = createRequire(path.join(root, 'package.json')).resolve
  const baseEntry = snapshot.packages.find((item) => item.name === base)
  if (
    !baseEntry ||
    snapshot.packages.find((item) => item.name === capabilities)?.version !== baseEntry.version
  )
    throw new Error('Platform base and capabilities must use the same release')
  const baseFile = resolve(base + '/package.json')
  const capabilityFile = resolve(capabilities + '/package.json')
  if (ipcPackage) {
    const ipc = createRequire(path.join(root, 'packages/ipc/package.json'))
    if (
      ipc.resolve(base + '/package.json') !== baseFile ||
      ipc.resolve(capabilities + '/package.json') !== capabilityFile
    )
      throw new Error('IPC and Desktop must load the same Platform packages')
  }
  if (createRequire(capabilityFile).resolve(base + '/package.json') !== baseFile)
    throw new Error('Capabilities and host must load the same Platform instance')
  const engineering = '@velaros-ai/engineering'
  const entries = [
    ...(snapshot.packages.some((item) => item.name === engineering)
      ? [
          'typecheck',
          'tests',
          'quality',
          'processLifecycle',
          'archGuard',
          'boundaries',
          'hostContracts',
        ].map((key) => [engineering, './' + key])
      : []),
    [base, '.'],
    [capabilities, './project'],
    [HostRuntime, './ProjectChanges'],
    [HostRuntime, './ConsoleModule'],
    ...[
      'bundleSizes',
      'archive',
      'nodeRuntime',
      'windowsNode',
      'windowsUpdate',
      'snapshot',
      'consumer',
    ].map((key) => ['@velaros-ai/host-build', './' + key]),
    [capabilities, './sessions'],
    [HostRuntime, './ConversationExecution'],
    [HostRuntime, './macCoreUpdateReuse.mjs'],
    [HostRuntime, './' + product + '/windows-update.cjs'],
    [HostRuntime, './' + product + '/windows-maintenance.ps1'],
  ]
  for (const [name, key] of entries) {
    const file = resolve(name + '/package.json')
    const entry = snapshot.packages.find((item) => item.name === name)
    if (!entry || !(await realpath(file)).startsWith(modules + path.sep))
      throw new Error('Unverified Platform installation or local link: ' + name)
    const archive = path.join(root, platformSnapshotDirectory, entry.sha256, entry.fileName)
    const manifest = JSON.parse(await readFile(file, 'utf8'))
    if (!verified.has(name)) {
      const packedManifest = await verifyArchive(archive, entry)
      if (JSON.stringify(manifest.exports) !== JSON.stringify(packedManifest.exports))
        throw new Error('Installed Platform export mismatch: ' + name)
      verified.add(name)
    }
    const exported = manifest.exports?.[key]
    const target = typeof exported === 'string' ? exported : exported?.import
    if (name === HostRuntime && createRequire(file).resolve(base + '/package.json') !== baseFile)
      throw new Error('Host runtime must share the application Platform instance')
    if (
      !target?.startsWith(
        name === '@velaros-ai/host-build' || name === engineering ? './lib/' : './dist/'
      ) ||
      target.includes('..') ||
      target.includes('\\')
    )
      throw new Error('Missing Platform export: ' + name + ' ' + key)
    const packed = execFileSync(
      'tar',
      ['-xOf', path.basename(archive), 'package/' + target.slice(2)],
      {
        cwd: path.dirname(archive),
        maxBuffer: 16 * 1024 * 1024,
      }
    )
    if (
      manifest.name !== name ||
      manifest.version !== entry.version ||
      !packed.equals(await readFile(path.resolve(path.dirname(file), target)))
    )
      throw new Error('Installed Platform differs from verified snapshot: ' + name)
  }
  // 真实包入口必须能加载；同名同版本也可能缺少当前客户端依赖的行为。
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { createSessionTaskHistory } from '@velaros-ai/velaros'
    import { createActEventProjector } from '@velaros-ai/velaros/renderer'
    import { sessionsOperations } from '@velaros-ai/capabilities/sessions'
    const projector = createActEventProjector()
    const pause = { kind: 'output-limit', message: 'paused' }
    const run = projector.applyLive({ type: 'state', runId: 'test', status: 'waiting', pause }).runs.test
    if (!sessionsOperations || run.notice?.kind !== pause.kind || run.failure)
      throw new Error('Platform pause contract mismatch')
    await createSessionTaskHistory().close()
  `,
    ],
    { cwd: root, timeout: 15000 }
  )
}
