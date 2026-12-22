import { expect, test } from 'bun:test'

import { AppError } from '@velaros-ai/core/error'

import type { FeaturesOperationContext, FeatureSummary } from '../index.js'
import { featuresOperations, FeatureLimits, VelarFeaturesModule } from '../index.js'

test('INV-1 拒绝安装不调用写入口', async () => {
  let installed = false
  const context: FeaturesOperationContext = {
    abortSignal: new AbortController().signal,
    authorize: async () => {
      throw new AppError('PERMISSION', 'declined')
    },
    recordEffect: () => {},
    features: {
      list: async () => [],
      validate: async () => ({
        schemaVersion: 1,
        id: 'sample',
        name: 'Sample',
        description: '',
        version: '1.0.0',
        prompt: '',
        source: 'native',
        diagnostics: [],
        toolDependencies: [],
      }),
      install: async () => {
        installed = true
        throw new AppError('INVARIANT', 'unexpected')
      },
      load: async () => {
        throw new AppError('INVARIANT', 'unexpected')
      },
      remove: async () => {},
    },
  }
  await expect(featuresOperations.install({ path: './sample' }, context)).rejects.toThrow(
    'declined'
  )
  expect(installed).toBe(false)
})

test('INV-2 取消后不加载资源', async () => {
  const controller = new AbortController()
  controller.abort()
  await expect(
    featuresOperations.load({ id: 'sample' }, {
      abortSignal: controller.signal,
    } as FeaturesOperationContext)
  ).rejects.toThrow()
})

test('INV-2 宿主读取尚未结束时取消仍立即结束本次等待', async () => {
  const controller = new AbortController()
  const loading = Promise.withResolvers<never>()
  const reason = new AppError('CANCELLED', '停止加载')
  const context = {
    abortSignal: controller.signal,
    features: { load: () => loading.promise },
  } as FeaturesOperationContext
  const pending = featuresOperations.load({ id: 'sample' }, context)
  controller.abort(reason)
  try {
    await expect(pending).rejects.toBe(reason)
  } finally {
    loading.reject(new AppError('UNAVAILABLE', '宿主稍后结束了读取'))
  }
})

test('INV-1 取消待授权的卸载不会发布写入，取消后也不会再次申请授权', async () => {
  const controller = new AbortController()
  const approval = Promise.withResolvers<void>()
  const reason = new AppError('CANCELLED', '停止卸载')
  let authorizations = 0
  let removals = 0
  const effects: string[] = []
  const context = {
    abortSignal: controller.signal,
    authorize: () => {
      authorizations += 1
      return approval.promise
    },
    recordEffect: (effect: string) => effects.push(effect),
    features: {
      remove: async () => {
        removals += 1
      },
    },
  } as FeaturesOperationContext
  const pending = featuresOperations.remove({ id: 'sample' }, context)
  controller.abort(reason)
  try {
    await expect(pending).rejects.toBe(reason)
    await expect(featuresOperations.remove({ id: 'sample' }, context)).rejects.toBe(reason)
  } finally {
    approval.resolve()
  }
  expect(authorizations).toBe(1)
  expect(removals).toBe(0)
  expect(effects).toEqual(['none', 'none'])
})

test('INV-3 搜索按作用域返回摘要，数量与查询上限和公开声明一致', async () => {
  const context = {
    abortSignal: new AbortController().signal,
    features: {
      discover: async () =>
        Array.from({ length: 30 }, (_, i) => ({
          id: 'check-' + i,
          scope: i === 28 ? 'person' : 'project',
          summary: 'React 性能优化',
          default: i === 28,
        })),
    },
  } as FeaturesOperationContext
  const find = (query: string, limit?: number) =>
    featuresOperations.search({ query, limit }, context)
  const first = await find('React 性能')
  expect(first.length).toBe(5)
  expect(first[0]?.scope).toBe('person')
  expect((await find('$check-2', 1)).map((item) => item.id)).toEqual(['check-2'])
  expect((await find('性能', FeatureLimits.results)).length).toBe(FeatureLimits.results)
  expect(await find('无关')).toEqual([])
  for (const n of [0, 1.5, FeatureLimits.results + 1])
    await expect(find('性能', n)).rejects.toThrow()
  await expect(find('a'.repeat(FeatureLimits.queryChars + 1))).rejects.toThrow()
  await expect(find('  ')).rejects.toThrow()
  for (const limit of [FeatureLimits.results, FeatureLimits.queryChars])
    expect(VelarFeaturesModule.operations.search.summary).toContain(String(limit))
})

test('INV-3 默认引用不筛选目录，也不阻止加载未引用能力', async () => {
  const selected: FeatureSummary = {
    schemaVersion: 1,
    id: 'selected',
    name: 'Selected',
    description: '',
    version: '1.0.0',
    prompt: '',
    source: 'native',
    diagnostics: [],
    toolDependencies: [],
    generation: 'selected-installation',
    installed: true,
    builtin: false,
    grants: [],
  }
  const available = { ...selected, id: 'available', generation: 'available-installation' }
  const loaded: string[] = []
  const signal = new AbortController().signal
  const unexpected = async (): Promise<never> => {
    throw new AppError('INVARIANT', 'Discovery and loading must not request management changes.')
  }
  const context: FeaturesOperationContext = {
    abortSignal: signal,
    authorize: unexpected,
    recordEffect: () => {},
    features: {
      selection: [{ id: selected.id, generation: 'selected-installation' }],
      list: async () => [selected, available],
      load: async (input, cancellation) => {
        expect(cancellation).toBe(signal)
        loaded.push(input.id)
        return {
          feature: available,
          directory: '/features/available',
          instructions: 'Use as needed.',
        }
      },
      validate: unexpected,
      install: unexpected,
      remove: unexpected,
    },
  }
  expect(
    (await featuresOperations.list(context)).map(({ id, selected }) => ({ id, selected }))
  ).toEqual([
    { id: 'selected', selected: true },
    { id: 'available', selected: false },
  ])
  expect(
    (await featuresOperations.search({ query: 'available' }, context)).map((item) => item.id)
  ).toEqual(['available'])
  expect(loaded).toEqual([])
  expect((await featuresOperations.load({ id: available.id }, context)).feature).toBe(available)
  expect(loaded).toEqual(['available'])
})

test('INV-1 安装授权等待期间修改原输入不改变已核验的来源与依赖脚本选择', async () => {
  const entered = Promise.withResolvers<void>()
  const approval = Promise.withResolvers<void>()
  const validated: unknown[] = []
  const approved: unknown[] = []
  const installed: unknown[] = []
  const effects: string[] = []
  const feature: FeatureSummary = {
    schemaVersion: 1,
    id: 'sample',
    name: 'Sample',
    description: '',
    version: '1.0.0',
    prompt: '',
    source: 'native',
    diagnostics: [],
    toolDependencies: [],
    generation: 'one',
    installed: true,
    builtin: false,
    grants: [],
  }
  const context: FeaturesOperationContext = {
    abortSignal: new AbortController().signal,
    authorize: async (operation, input) => {
      expect(operation).toBe('install')
      approved.push({ ...input })
      entered.resolve()
      await approval.promise
    },
    recordEffect: (effect) => effects.push(effect),
    features: {
      list: async () => [],
      validate: async (input) => {
        validated.push({ ...input })
        return feature
      },
      install: async (input) => {
        installed.push({ ...input })
        return feature
      },
      load: async () => {
        throw new AppError('INVARIANT', 'unexpected load')
      },
      remove: async () => {
        throw new AppError('INVARIANT', 'unexpected remove')
      },
    },
  }
  const input = { path: './approved', allowDependencyScripts: false }
  const pending = featuresOperations.install(input, context)
  try {
    await entered.promise
    input.path = './unapproved'
    input.allowDependencyScripts = true
  } finally {
    approval.resolve()
  }
  expect(await pending).toBe(feature)
  expect(validated).toEqual([{ path: './approved' }])
  expect(approved).toEqual([{ path: './approved', allowDependencyScripts: false }])
  expect(installed).toEqual(approved)
  expect(effects).toEqual(['none', 'unknown', 'committed'])
})

test('INV-1 卸载授权等待期间修改原输入不改变获准卸载的身份', async () => {
  const entered = Promise.withResolvers<void>()
  const approval = Promise.withResolvers<void>()
  const approved: unknown[] = []
  const removed: unknown[] = []
  const effects: string[] = []
  const context: FeaturesOperationContext = {
    abortSignal: new AbortController().signal,
    authorize: async (operation, input) => {
      expect(operation).toBe('remove')
      approved.push({ ...input })
      entered.resolve()
      await approval.promise
    },
    recordEffect: (effect) => effects.push(effect),
    features: {
      list: async () => [],
      validate: async () => {
        throw new AppError('INVARIANT', 'unexpected validate')
      },
      install: async () => {
        throw new AppError('INVARIANT', 'unexpected install')
      },
      load: async () => {
        throw new AppError('INVARIANT', 'unexpected load')
      },
      remove: async (input) => {
        removed.push({ ...input })
      },
    },
  }
  const input = { id: 'approved' }
  const pending = featuresOperations.remove(input, context)
  try {
    await entered.promise
    input.id = 'unapproved'
  } finally {
    approval.resolve()
  }
  await pending
  expect(approved).toEqual([{ id: 'approved' }])
  expect(removed).toEqual(approved)
  expect(effects).toEqual(['none', 'unknown', 'committed'])
})
