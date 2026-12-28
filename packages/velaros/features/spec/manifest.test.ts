import { expect, test } from 'bun:test'
import { z } from 'zod'

import browserFeature from '../../skills/resources/browser/feature.json'

import {
  assertBilingualFeature,
  FeatureCategories,
  FeatureContributionPoints,
  featureLocalizationFields,
  featureManifestSdk as sdk,
  type FeatureActionContribution,
  type FeatureManifestV2,
  type FeatureSnapshotOptions,
  resolveFeatureText,
  validateFeatureText,
} from '../contracts.js'

const metrics = {
  schemaVersion: 2,
  id: 'text-metrics',
  name: '文本统计',
  description: '统计所选文本的非空行数。',
  version: '1.0.0',
  hostApi: '^1.0.0',
  runtime: {
    modules: [{ module: 'feature:text-metrics', entry: 'provider.mjs', contract: 'provider.d.ts' }],
  },
  contributes: {
    actions: [
      {
        id: 'count-selected-lines',
        slot: 'text-selection',
        label: '统计非空行',
        call: { module: 'feature:text-metrics', operation: 'count' },
        input: { text: { from: 'selection.text' } },
        result: 'inline',
      },
    ],
  },
} satisfies FeatureManifestV2

const report = {
  schemaVersion: 2,
  id: 'project-report',
  name: '项目周报',
  description: '展示当前项目周报。',
  version: '1.0.0',
  hostApi: '^1.0.0',
  featureDependencies: [{ id: 'scheduled-tasks', version: '^1.0.0', optional: true }],
  contributes: {
    pages: [
      {
        id: 'overview',
        label: '项目周报',
        slot: 'sidebar',
        view: 'ui/overview.html',
        when: 'project.bound',
      },
    ],
  },
} satisfies FeatureManifestV2

const host: FeatureSnapshotOptions = {
  hostApiVersion: '1.1.0',
  operations: [{ featureId: metrics.id, ...metrics.contributes.actions[0].call }],
}

function expectFieldError(run: () => unknown, code: string, path: string): void {
  expect(run).toThrow(
    expect.objectContaining({ name: 'AppError', code, context: expect.objectContaining({ path }) })
  )
}

test('INV-4 开发者示例经公开合同解析；纯工具、说明、页面和服务都可独立声明', () => {
  const parsed = sdk.parse(metrics)
  expect(parsed).toEqual(metrics)
  expect(parsed.contributes?.actions).not.toBe(metrics.contributes.actions)
  expect(sdk.parse(report)).toEqual(report)
  const guide = { ...report, contributes: undefined, instructions: '指南/SKILL.md' }
  const scheduler = {
    ...report,
    id: 'daily',
    contributes: { services: [{ id: 'timer', entry: 'lib/start.mjs', start: 'onEnable' }] },
  }
  expect(sdk.parse(guide)).toEqual(guide)
  expect(sdk.parse(scheduler)).toEqual(scheduler)
  expect(sdk.validateSnapshot([parsed, report], host)).toEqual({ unavailableActionKeys: [] })
  expect(FeatureContributionPoints.actionInputs.chat).toBe('chat.input')
})

test('INV-4 未知字段、来源声明、自由表达式和位置不提供的输入都定位到作者字段', () => {
  const action = metrics.contributes.actions[0]
  const withAction = (value: unknown) => ({ ...metrics, contributes: { actions: [value] } })
  for (const key of ['source', 'builtin', 'publisher', 'grants', 'generation'])
    expectFieldError(() => sdk.parse({ ...metrics, [key]: 'trusted' }), 'VALIDATION', key)
  expect(() => sdk.parse({ ...report, hostApi: '' })).toThrow(
    expect.objectContaining({ context: { featureId: report.id, path: 'hostApi' } })
  )
  for (const [manifest, path] of [
    [{ ...metrics, schemaVersion: 1 }, 'schemaVersion'],
    [{ ...report, id: '../reports' }, 'id'],
    [{ ...report, hostApi: '  ' }, 'hostApi'],
    [{ ...report, version: '1.x' }, 'version'],
    [{ ...report, contributes: { previews: [] } }, 'contributes.previews'],
    [withAction({ ...action, slot: 'unknown' }), 'contributes.actions[0].slot'],
    [withAction({ ...action, slot: 'chat' }), 'contributes.actions[0].input.text.from'],
    [withAction({ ...action, result: 'execute' }), 'contributes.actions[0].result'],
    [withAction({ ...action, when: 'project.bound || true' }), 'contributes.actions[0].when'],
    [withAction({ ...action, when: 'dependency.unknown.enabled' }), 'contributes.actions[0].when'],
    [
      withAction({ ...action, input: JSON.parse('{"__proto__":{"from":"selection.text"}}') }),
      'contributes.actions[0].input',
    ],
    [
      withAction({ ...action, call: { ...action.call, operation: 'constructor' } }),
      'contributes.actions[0].call.operation',
    ],
    [
      {
        ...metrics,
        runtime: { modules: [{ ...metrics.runtime.modules[0], module: 'velaros:system' }] },
      },
      'runtime.modules[0].module',
    ],
  ] as const)
    expectFieldError(() => sdk.parse(manifest), 'VALIDATION', path)
})

test('INV-4 归档文件引用逐项拒绝绝对、越界、URL 或跨平台含义不一致的路径', () => {
  const page = report.contributes.pages[0]
  for (const view of ['ui/page.htm', 'ui/page.HTML', 'ui/page.HtM'])
    expect(
      sdk.parse({ ...report, contributes: { pages: [{ ...page, view }] } }).contributes?.pages?.[0]
        ?.view
    ).toBe(view)
  for (const view of [
    '../x.html',
    '/x.html',
    'C:/x.html',
    '\\\\server\\x.html',
    'https://site.invalid/x.html',
    'ui/./x.html',
    'ui//x.html',
    'ui/.. /x.html',
    '%2e%2e/x.html',
    'ui/nul.html',
    'ui/x.html?y.html',
    'ui/x.html#y.html',
    'ui/\0x.html',
    'ui/app.js',
  ])
    expectFieldError(
      () => sdk.parse({ ...report, contributes: { pages: [{ ...page, view }] } }),
      'VALIDATION',
      'contributes.pages[0].view'
    )
  expectFieldError(
    () => sdk.parse({ ...report, instructions: '../SKILL.md' }),
    'VALIDATION',
    'instructions'
  )
  for (const field of ['entry', 'contract'])
    expectFieldError(
      () =>
        sdk.parse({
          ...metrics,
          runtime: { modules: [{ ...metrics.runtime.modules[0], [field]: '../provider' }] },
        }),
      'VALIDATION',
      `runtime.modules[0].${field}`
    )
  expectFieldError(
    () =>
      sdk.parse({
        ...report,
        contributes: { services: [{ id: 'timer', start: 'onEnable', entry: 'file:service.mjs' }] },
      }),
    'VALIDATION',
    'contributes.services[0].entry'
  )
})

test('INV-5 稳定键隔离包与贡献种类，拒绝保留键、重复身份和独占服务争用', () => {
  const other = { ...report, id: '@acme/report', version: '2.0.0' }
  const key = sdk.contributionKey(other.id, 'page', 'overview')
  expect(key).toBe('@acme/report:page:overview')
  expect(sdk.contributionKey(other.id, 'action', 'overview')).not.toBe(key)
  expect(sdk.contributionKey(report.id, 'page', 'overview')).not.toBe(key)
  expectFieldError(() => sdk.contributionKey(other.id, 'page', 'fake:key'), 'VALIDATION', 'localId')
  for (const pair of [
    [other, report],
    [report, other],
  ])
    expect(sdk.validateSnapshot(pair, host).unavailableActionKeys).toEqual([])
  expectFieldError(() => sdk.validateSnapshot([other, other], host), 'CONFLICT', 'id')
  expectFieldError(
    () => sdk.validateSnapshot([other], { ...host, reservedFeatureIds: [other.id] }),
    'CONFLICT',
    'id'
  )
  expectFieldError(
    () => sdk.validateSnapshot([other], { ...host, reservedContributionKeys: [key] }),
    'CONFLICT',
    'contributes.pages[0].id'
  )
  const page = report.contributes.pages[0]
  expectFieldError(
    () => sdk.parse({ ...other, contributes: { pages: [page, page] } }),
    'CONFLICT',
    'contributes.pages[1]'
  )
  const service = {
    id: 'overview',
    entry: 'service.js',
    start: 'onEnable',
    exclusiveKey: 'scheduler',
  } as const
  const a = { ...other, contributes: { pages: [page], services: [service] } }
  expect(sdk.validateSnapshot([a], host).unavailableActionKeys).toEqual([])
  const b = { ...a, id: 'tasks' }
  for (const pair of [
    [a, b],
    [b, a],
  ]) {
    const validate = () => sdk.validateSnapshot(pair, host)
    expectFieldError(validate, 'CONFLICT', 'contributes.services[0].exclusiveKey')
    expect(validate).toThrow('@acme/report:service:overview')
    expect(validate).toThrow('tasks:service:overview')
  }
  expectFieldError(
    () => sdk.validateSnapshot([metrics, { ...metrics, id: 'other' }], host),
    'CONFLICT',
    'runtime.modules[0].module'
  )
})

test('INV-5 宿主与产品依赖使用相同的 npm 版本规则，激活前检查缺失、版本与环', () => {
  expect(sdk.satisfiesVersion('0.2.8+build.1', '^0.2.3')).toBe(true)
  expect(sdk.satisfiesVersion('0.3.0', '^0.2.3')).toBe(false)
  expect(sdk.satisfiesVersion('2.0.0-beta.1', '^2.0.0')).toBe(false)
  expect(sdk.satisfiesVersion('2.0.0-beta.1', '>=2.0.0-beta.0 <3')).toBe(true)
  for (const [version, range] of [
    ['1.0.0', ' '],
    ['1.0.0', 'later'],
    ['1.x', '*'],
  ])
    expect(sdk.satisfiesVersion(version, range)).toBe(false)
  expectFieldError(
    () => sdk.validateSnapshot([report], { hostApiVersion: '2.0.0' }),
    'UNAVAILABLE',
    'hostApi'
  )
  expectFieldError(
    () => sdk.validateSnapshot([report], { hostApiVersion: '^1' }),
    'VALIDATION',
    'hostApiVersion'
  )
  const dep = { id: metrics.id, version: '^1' }
  const required = { ...report, featureDependencies: [dep] }
  expectFieldError(
    () => sdk.validateSnapshot([required], host),
    'UNAVAILABLE',
    'featureDependencies[0]'
  )
  expectFieldError(
    () => sdk.validateSnapshot([required, { ...metrics, version: '2.0.0' }], host),
    'UNAVAILABLE',
    'featureDependencies[0]'
  )
  expectFieldError(
    () => sdk.parse({ ...report, featureDependencies: [dep, dep] }),
    'CONFLICT',
    'featureDependencies[1]'
  )
  const cyclic = {
    ...metrics,
    featureDependencies: [{ id: report.id, version: '*', optional: true }],
  }
  expectFieldError(
    () => sdk.validateSnapshot([cyclic, required], host),
    'CONFLICT',
    'featureDependencies'
  )
})

test('INV-5 动作只引用已核实的公开操作，缺席或不兼容的可选提供者只撤回关联动作', () => {
  const call = metrics.contributes.actions[0].call
  const action: FeatureActionContribution = {
    id: 'count',
    label: '统计',
    slot: 'chat',
    call,
    input: { text: { from: 'chat.input' } },
  }
  const optional = {
    ...report,
    featureDependencies: [{ id: metrics.id, version: '^1', optional: true }],
    contributes: { ...report.contributes, actions: [action] },
  }
  expect(sdk.validateSnapshot([optional, metrics], host)).toEqual({ unavailableActionKeys: [] })
  for (const candidates of [[optional], [optional, { ...metrics, version: '2.0.0' }]])
    expect(sdk.validateSnapshot(candidates, host)).toEqual({
      unavailableActionKeys: ['project-report:action:count'],
    })
  const contextual = {
    ...metrics,
    featureDependencies: report.featureDependencies,
    contributes: {
      actions: [
        ...metrics.contributes.actions,
        { ...action, id: 'scheduled', when: 'dependency.scheduled-tasks.enabled' },
      ],
    },
  } satisfies FeatureManifestV2
  expect(sdk.validateSnapshot([contextual], host).unavailableActionKeys).toEqual([
    'text-metrics:action:scheduled',
  ])
  expectFieldError(
    () => sdk.validateSnapshot([metrics], { hostApiVersion: '1.1.0' }),
    'VALIDATION',
    'contributes.actions[0].call'
  )
  const foreign = { ...action, call: { ...call, featureId: metrics.id } }
  expectFieldError(
    () => sdk.parse({ ...report, contributes: { actions: [foreign] } }),
    'VALIDATION',
    'contributes.actions[0].call.featureId'
  )
  expectFieldError(
    () => sdk.validateSnapshot([metrics, { ...report, contributes: { actions: [action] } }], host),
    'VALIDATION',
    'contributes.actions[0].call'
  )
  const alias = { ...metrics, id: '@acme/metrics' }
  const viaAlias = {
    ...optional,
    featureDependencies: [{ id: alias.id, version: '^1', optional: true }],
    contributes: { actions: [{ ...action, call: { ...call, featureId: alias.id } }] },
  }
  expect(
    sdk.validateSnapshot([viaAlias, alias], {
      ...host,
      operations: [{ ...call, featureId: alias.id }],
    }).unavailableActionKeys
  ).toEqual([])
  expect(sdk.validateSnapshot([viaAlias], host).unavailableActionKeys).toEqual([
    'project-report:action:count',
  ])
})

const english = { name: 'Velar', description: 'View reports.' }
const chinese = { name: 'Velar', description: '查看报告。' }
const french = { name: 'Rapports', description: 'Consulter les rapports.' }
const localized = {
  ...report,
  ...chinese,
  defaultLocale: 'zh-Hans-CN',
  translations: { 'en-US': english, fr: french },
}

test('INV-7 官方与内置按声明的中文和英文发布；单语第三方与多语种共用接口和身份', () => {
  expect(assertBilingualFeature(browserFeature)).toBeUndefined()
  expect(resolveFeatureText(browserFeature, 'en-GB')).toEqual(browserFeature.translations.en)
  const parsed = sdk.parse(localized)
  expect(assertBilingualFeature(parsed)).toBeUndefined()
  expect(parsed.translations?.['en-US']).not.toBe(english)
  expect(validateFeatureText(report)).toBeUndefined()
  expectFieldError(() => assertBilingualFeature(report), 'VALIDATION', 'translations')
  expectFieldError(
    () => assertBilingualFeature({ ...chinese, translations: { en: english } }),
    'VALIDATION',
    'translations'
  )
  expect(
    assertBilingualFeature({ ...french, translations: { zh: chinese, en: english } })
  ).toBeUndefined()
  const single = { ...report, id: '@velaros-ai/third-party' }
  expect(sdk.validateSnapshot([single], host)).toEqual({ unavailableActionKeys: [] })
  expect(resolveFeatureText(single, 'en')).toEqual({
    name: report.name,
    description: report.description,
  })
  expect(resolveFeatureText(sdk.parse({ ...single, description: '' }), 'zh')).toEqual({
    name: report.name,
    description: '',
  })
})

test('INV-7 语言按整对文案匹配，先精确命中，再选同语种原文或译文，最后取原文', () => {
  const traditional = { name: '報告', description: '檢視報告。' }
  const british = { name: 'UK reports', description: 'View UK reports.' }
  const translations = { ...localized.translations, 'zh-Hant': traditional, 'en-GB': british }
  const feature = { ...localized, translations }
  expect(resolveFeatureText(feature, 'zH-hANT')).toEqual(traditional)
  expect(resolveFeatureText(feature, 'zh-HK')).toEqual(chinese)
  expect(resolveFeatureText(feature, 'en-us')).toEqual(english)
  expect(resolveFeatureText(feature, 'fr-CA')).toEqual(french)
  expect(resolveFeatureText(feature, 'de')).toEqual(chinese)
  expect(resolveFeatureText(feature, 'zh_CN')).toEqual(chinese)
  // 同语种有多份地区译文时，选择与对象的枚举顺序无关。
  for (const entries of [Object.entries(translations), Object.entries(translations).reverse()]) {
    expect(
      resolveFeatureText({ ...feature, translations: Object.fromEntries(entries) }, 'en-AU')
    ).toEqual(british)
  }
  expect(
    resolveFeatureText({ ...feature, translations: { ...translations, en: english } }, 'en-AU')
  ).toEqual(english)
})

test('INV-7 v1、目录记录和 v2 在边界复用字段规则与规范语言码查重', () => {
  const catalog = z.strictObject({
    name: z.string(),
    description: z.string(),
    ...featureLocalizationFields,
  })
  expect(catalog.parse(english)).toEqual(english)
  for (const [fields, code, path] of [
    [{ defaultLocale: 'en_US' }, 'VALIDATION', 'defaultLocale'],
    [{ defaultLocale: '' }, 'VALIDATION', 'defaultLocale'],
    [{ translations: { '': english } }, 'VALIDATION', 'translations.'],
    [{ translations: { 'en US': english } }, 'VALIDATION', 'translations.en US'],
    [{ translations: { en: { name: ' ' } } }, 'VALIDATION', 'translations.en.name'],
    [{ translations: { en: { name: 'Velar' } } }, 'VALIDATION', 'translations.en.description'],
    [
      { translations: { en: { ...english, description: ' \t' } } },
      'VALIDATION',
      'translations.en.description',
    ],
    [
      { translations: { en: { ...english, grants: ['admin'] } } },
      'VALIDATION',
      'translations.en.grants',
    ],
    [{ translations: null }, 'VALIDATION', 'translations'],
    [{ translations: [] }, 'VALIDATION', 'translations'],
    [{ translations: JSON.parse('{"__proto__":{}}') }, 'VALIDATION', 'translations'],
    [
      { defaultLocale: 'ZH-hans', translations: { 'zh-Hans': chinese } },
      'CONFLICT',
      'translations.zh-Hans',
    ],
    [{ translations: { 'en-US': english, 'en-us': english } }, 'CONFLICT', 'translations.en-us'],
    [{ translations: { he: english, iw: french } }, 'CONFLICT', 'translations.iw'],
    [{ name: ' ', translations: { fr: french } }, 'VALIDATION', 'name'],
    [{ description: '', translations: { fr: french } }, 'VALIDATION', 'description'],
  ] as const) {
    const text = { ...chinese, defaultLocale: 'zh-CN', ...fields }
    expectFieldError(() => sdk.parse({ ...report, ...text }), code, path)
    expectFieldError(() => validateFeatureText(text), code, path)
    expectFieldError(() => assertBilingualFeature(text), code, path)
  }
  const declared = catalog.parse({
    ...english,
    defaultLocale: 'en-US',
    translations: { 'en-us': english },
  })
  expectFieldError(() => validateFeatureText(declared), 'CONFLICT', 'translations.en-us')
  expectFieldError(
    () => assertBilingualFeature({ description: 'English', translations: { zh: chinese } }),
    'VALIDATION',
    'name'
  )
})

test('INV-8 对外 API 只能显式引用本包真实导出的操作，合同拒绝任意路由及跨包转授', () => {
  const api = {
    id: 'count',
    label: 'Count',
    call: { module: 'feature:text-metrics', operation: 'count' },
  }
  const manifest = { ...metrics, contributes: { api: [api] } }
  const options = { hostApiVersion: '1.0.0', operations: [{ featureId: metrics.id, ...api.call }] }
  expect(sdk.validateSnapshot([manifest], options).unavailableActionKeys).toEqual([])
  expect(() => sdk.validateSnapshot([manifest], { ...options, operations: [] })).toThrow(
    'contributes.api'
  )
  expect(() => sdk.parse({ ...manifest, contributes: { api: [api, api] } })).toThrow('重复声明')
  expect(() =>
    sdk.parse({ ...manifest, contributes: { api: [{ ...api, path: '/v1/global' }] } })
  ).toThrow('path')
  expect(() =>
    sdk.parse({
      ...manifest,
      contributes: { api: [{ ...api, call: { ...api.call, module: 'feature:other' } }] },
    })
  ).toThrow('本包')
})

test('one explicit display category is independent of contributions and permissions', () => {
  expect(FeatureCategories).toEqual(['skill', 'tool', 'extension'])
  for (const category of FeatureCategories)
    expect(sdk.parse({ ...metrics, category })).toEqual({ ...sdk.parse(metrics), category })
  for (const category of ['other', ['tool', 'extension'], null])
    expect(() => sdk.parse({ ...metrics, category })).toThrow()
  expect(browserFeature.category).toBe('tool')
})
