import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { FuseVersion, FuseV1Options, flipFuses } from '@electron/fuses'
import { createNpmSkillInstaller } from '@velaros-ai/capabilities/skills'
import { createLocalShellHost } from '@velaros-ai/velaros/execution/local'
import { createNodeExecutionEnvironment } from '@velaros-ai/velaros/node'
import { createNodeCodeRunner } from '@velaros-ai/velaros/script'

const require = createRequire(import.meta.url)
const root = await mkdtemp(join(tmpdir(), 'electron win compatibility '))
const application = join(root, 'Electron host')
const runtime = join(application, 'node.exe')
const npmLauncher = join(application, 'npm-node', 'node.exe')
const npmCli = join(dirname(require.resolve('npm/package.json')), 'bin', 'npm-cli.js')
const environment = {
  ELECTRON_RUN_AS_NODE: '1',
  PATH: application + delimiter + process.env.PATH,
}
const signal = new AbortController().signal

before(async () => {
  const original = require('electron')
  await cp(dirname(original), application, { recursive: true, verbatimSymlinks: true })
  const copy = join(application, 'electron.exe')
  await flipFuses(copy, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: true,
  })
  // This public probe uses an executable alias to test Windows PATH and subprocess behavior.
  await link(copy, runtime)
  await mkdir(dirname(npmLauncher))
  await writeFile(join(dirname(npmLauncher), 'electron-version.txt'), require('electron/package.json').version)
  // The npm adapter owns its environment. The node command must enable Node mode itself.
  execFileSync(join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'), [
    '/nologo', '/target:exe', '/platform:x64', `/out:${npmLauncher}`,
    join(import.meta.dirname, 'windows-node-probe-launcher.cs'),
  ], { timeout: 25_000, windowsHide: true })
  const version = execFileSync(runtime, ['-p', 'process.versions.node'], {
    env: { ...process.env, ...environment }, encoding: 'utf8', timeout: 15_000,
    windowsHide: true,
  }).trim()
  assert.match(version, /^24\./)
  console.log('WINDOWS_ELECTRON_NODE_READY', version)
})

after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))

test('Windows script subprocesses retain their authorized capability preloads', { timeout: 30_000 }, async () => {
  const cwd = join(root, 'capability project')
  const directory = join(root, 'script runs')
  await mkdir(cwd)
  await mkdir(directory)
  const host = createLocalShellHost({ cwd, processConfinement: { mode: 'danger-full-access' } })
  try {
    const runtimeEnvironment = createNodeExecutionEnvironment({
      cwd, directory, executable: runtime, environment, host,
    })
    const runner = createNodeCodeRunner({
      cwd, directory, execute: (...args) => runtimeEnvironment.execute(...args),
    })
    await writeFile(join(cwd, 'child.mjs'), `
      import { read } from 'probe:capability'
      const data = await read()
      if (process.send) process.send(data)
      else console.log(data)
    `)
    console.log('WINDOWS_CHILD_CAPABILITY_START')
    const result = await runner.run({
      source: `
        import { execFileSync, fork } from 'node:child_process'
        const direct = Number(execFileSync(process.execPath, ['child.mjs'], { encoding: 'utf8' }).trim())
        const forked = await new Promise((resolve, reject) => {
          const child = fork('child.mjs')
          child.on('message', resolve)
          child.on('error', reject)
          child.on('exit', code => { if (code) reject(new Error(String(code))) })
        })
        console.log(JSON.stringify({ direct, forked }))
      `,
      timeoutMs: 15_000,
      operations: { 'probe:capability': ['read'] },
      modules: {},
      blobs: {},
      input: undefined,
    }, async () => ({ value: 42 }), () => {}, signal)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.deepEqual(JSON.parse(result.process.stdout.trim()), { direct: 42, forked: 42 })
    assert.notEqual(result.process.cleanupIncomplete, true)
    console.log('WINDOWS_CHILD_CAPABILITY_PASS')
  } finally { await host.dispose() }
})

test('Windows npm postinstall resolves node and runs the Electron executable', { timeout: 30_000 }, async () => {
  const cwd = join(root, 'npm project')
  const vendor = join(cwd, 'dependency')
  await mkdir(vendor, { recursive: true })
  await writeFile(join(cwd, 'package.json'), JSON.stringify({
    name: 'probe-consumer', version: '1.0.0', dependencies: { 'lifecycle-dependency': 'file:./dependency' },
  }))
  await writeFile(join(vendor, 'package.json'), JSON.stringify({
    name: 'lifecycle-dependency', version: '1.0.0',
    scripts: { postinstall: 'node verify.cjs "two words"' },
  }))
  await writeFile(join(vendor, 'verify.cjs'), `
    require('node:fs').writeFileSync('proof.json',
      JSON.stringify({ executable: process.execPath, node: process.versions.node, argv: process.argv[2] }))
  `)
  const host = createLocalShellHost({ cwd, processConfinement: { mode: 'danger-full-access' } })
  try {
    const installer = createNpmSkillInstaller({
      executable: npmLauncher, npmCli, cacheDirectory: join(root, 'cache'), host,
    })
    console.log('WINDOWS_NPM_LIFECYCLE_START')
    await installer.install(cwd, true, AbortSignal.timeout(25_000))
    const proof = JSON.parse(await readFile(join(cwd, 'node_modules/lifecycle-dependency/proof.json'), 'utf8'))
    assert.equal(proof.argv, 'two words')
    assert.equal(proof.node, execFileSync(runtime, ['-p', 'process.versions.node'], {
      cwd, env: { ...process.env, ...environment }, encoding: 'utf8', timeout: 10_000, windowsHide: true,
    }).trim())
    assert.equal((await stat(proof.executable, { bigint: true })).ino, (await stat(runtime, { bigint: true })).ino)
    console.log('WINDOWS_NPM_LIFECYCLE_PASS')
  } finally { await host.dispose() }
})

test('Windows npm can compile and load a V8 native addon for Electron', { timeout: 175_000 }, async () => {
  const cwd = join(root, 'native npm project')
  const vendor = join(cwd, 'native-addon')
  const pkgName = 'electron-native-probe'
  const nodeGyp = join(dirname(npmCli), '../node_modules/node-gyp/bin/node-gyp.js').replaceAll('\\', '/')
  await mkdir(vendor, { recursive: true })
  await writeFile(join(cwd, 'package.json'), JSON.stringify({
    name: 'native-probe-consumer', version: '1.0.0', dependencies: { [pkgName]: 'file:./native-addon' },
  }))
  await writeFile(join(vendor, 'package.json'), JSON.stringify({
    name: pkgName, version: '1.0.0', gypfile: true,
    scripts: { install: `node "${nodeGyp}" rebuild` },
  }))
  await writeFile(join(vendor, 'binding.gyp'), '{ "targets": [{ "target_name": "probe", "sources": ["probe.cc"], "win_delay_load_hook": "true" }] }')
  await writeFile(join(vendor, 'probe.cc'), `
#include <node.h>
static void Initialize(v8::Local<v8::Object> exports) {
  auto* isolate = v8::Isolate::GetCurrent();
  exports->Set(isolate->GetCurrentContext(), v8::String::NewFromUtf8Literal(isolate, "value"),
               v8::Integer::New(isolate, 42)).Check();
}
NODE_MODULE(NODE_GYP_MODULE_NAME, Initialize)
`)
  const host = createLocalShellHost({ cwd, processConfinement: { mode: 'danger-full-access' } })
  try {
    const installer = createNpmSkillInstaller({
      executable: npmLauncher, npmCli, cacheDirectory: join(root, 'native-cache'), host,
    })
    console.log('WINDOWS_NATIVE_ADDON_START')
    await installer.install(cwd, true, AbortSignal.timeout(155_000))
    const addon = join(cwd, 'node_modules', pkgName, 'build/Release/probe.node')
    const result = execFileSync(npmLauncher, [
      '-p', 'JSON.stringify({ value: require(process.argv[1]).value, abi: process.versions.modules })', addon,
    ], { cwd, encoding: 'utf8', timeout: 15_000, windowsHide: true })
    const proof = JSON.parse(result)
    assert.equal(proof.value, 42)
    assert.notEqual(proof.abi, process.versions.modules)
    console.log('WINDOWS_ELECTRON_NATIVE_ADDON_PASS', proof)
  } finally { await host.dispose() }
})
