import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire, isBuiltin } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { createContext, runInContext } from 'node:vm'

import ts from 'typescript'
import { build } from 'vite'

test('copied Feature v2 SDK typechecks and runs in Node and a browser with the host error constructor', async (t) => {
  const root = resolve(import.meta.dirname, '../..')
  const consumer = await mkdtemp(join(tmpdir(), 'velaros-feature-contract-'))
  t.after(() => rm(consumer, { recursive: true, force: true }))
  const dependencies = createRequire(join(root, 'packages/velaros/package.json'))
  await mkdir(join(consumer, 'node_modules'))
  for (const name of ['zod', 'semver']) {
    const directory = dirname(dependencies.resolve(`${name}/package.json`))
    await symlink(directory, join(consumer, 'node_modules', name), 'junction')
  }
  for (const name of ['manifest-v2.mjs', 'manifest-v2.d.mts']) {
    await copyFile(join(root, 'baselines/features', name), join(consumer, name))
  }
  // 复现发行版 Core 子路径，让 Node 裸导入与 Vite 使用同一个宿主包。
  const host = join(consumer, 'node_modules/@velaros-ai/velaros')
  await build({
    configFile: false,
    publicDir: false,
    logLevel: 'silent',
    build: {
      target: 'es2022',
      outDir: host,
      lib: {
        entry: join(root, 'packages/core/src/error.ts'),
        formats: ['es'],
        fileName: () => 'error.mjs',
      },
    },
  })
  await writeFile(
    join(host, 'package.json'),
    JSON.stringify({ name: '@velaros-ai/velaros', exports: { './core/error': './error.mjs' } })
  )
  const sdk = await import(pathToFileURL(join(consumer, 'manifest-v2.mjs')).href)
  const sample = {
    name: '笔记',
    description: '查看笔记。',
    defaultLocale: 'zh-CN',
    translations: { en: { name: 'Notes', description: 'View notes.' } },
  }
  sdk.assertBilingualFeature(sample)
  assert.deepEqual(sdk.resolveFeatureText(sample, 'en-GB'), sample.translations.en)
  const main = join(consumer, 'index.mts')
  await writeFile(
    main,
    `
import { z } from 'zod'
import { assertBilingualFeature, featureLocalizationFields, featureManifestSdk, resolveFeatureText, validateFeatureText, type LocalizedFeatureText, type FeatureManifestV2, type FeatureText } from './manifest-v2.mjs'
const record = z.strictObject({name: z.string(), description: z.string(), ...featureLocalizationFields})
const text: LocalizedFeatureText = record.parse(${JSON.stringify(sample)})
validateFeatureText(text)
assertBilingualFeature(text)
export const english: FeatureText = resolveFeatureText(text, 'en-US')
const report: FeatureManifestV2 = featureManifestSdk.parse({
  schemaVersion: 2, id: 'report', name: 'Report', description: '', version: '1.0.0', hostApi: '^1',
})
export const hidden = featureManifestSdk.validateSnapshot([report], {hostApiVersion: '1.1.0'}).unavailableActionKeys
export const key = featureManifestSdk.contributionKey(report.id, 'page', 'overview')
`
  )
  const program = ts.createProgram([main], {
    module: ts.ModuleKind.NodeNext,
    target: ts.ScriptTarget.ES2023,
    strict: true,
    skipLibCheck: false,
    noEmit: true,
    types: [],
  })
  assert.deepEqual(
    ts
      .getPreEmitDiagnostics(program)
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')),
    []
  )
  const browserEntry = join(consumer, 'browser.mjs')
  await writeFile(
    browserEntry,
    `
export { english, hidden, key } from './index.mts'
import { featureManifestSdk } from './manifest-v2.mjs'
import { AppError } from '@velaros-ai/velaros/core/error'
export function invalidField() {
  try { featureManifestSdk.contributionKey('report', 'page', '') }
  catch (error) { if (error.constructor === AppError) return error.context.path }
}
`
  )
  const [bundle] = await build({
    root: consumer,
    configFile: false,
    publicDir: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'feature-contract-browser',
        enforce: 'pre',
        resolveId(name) {
          if (isBuiltin(name)) this.error(`Feature browser contract imports ${name}`)
        },
      },
    ],
    build: {
      target: 'es2022',
      write: false,
      lib: { entry: browserEntry, formats: ['iife'], name: 'FeatureConsumer' },
    },
  })
  const [chunk] = bundle.output
  assert.deepEqual([...chunk.imports, ...chunk.dynamicImports], [])
  const browser = createContext(
    { URL, TextEncoder, TextDecoder },
    { codeGeneration: { strings: false, wasm: false } }
  )
  runInContext(chunk.code, browser)
  assert.equal(browser.FeatureConsumer.english.description, sample.translations.en.description)
  assert.equal(browser.FeatureConsumer.key, 'report:page:overview')
  assert.equal(browser.FeatureConsumer.hidden.length, 0)
  assert.equal(browser.FeatureConsumer.invalidField(), 'localId')
})
