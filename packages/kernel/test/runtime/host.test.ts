import { describe, expect, test } from 'bun:test'

import type { KernelModuleIsolation } from '../../src/contract/constants'
import type { KernelModuleActivateContext } from '../../src/contract/provides'
import type { KernelModuleDefinition } from '../../src/contract/requires'
import type { KernelPermissionBroker } from '../../src/contract/requires'
import { KernelModuleHost } from '../../src/impl/runtime/KernelModuleHost'
import { kernelModules } from '../../src/impl/runtime/KernelModuleKit'
import type { CapabilityToken } from '../../src/types/kernel.js'
import { KernelError } from '../../src/utils/errors'

interface ValueService {
  read(): string
}

const ValueCapability = kernelModules.token<ValueService>('test.value')
const DerivedCapability = kernelModules.token<ValueService>('test.derived')
const CompatibleVersionCapability = kernelModules.token<ValueService>('test.versioned', '1.4.0')
const IncompatibleVersionCapability = kernelModules.token<ValueService>('test.versioned', '2.0.0')

function moduleDefinition(options: {
  id: string
  version?: string
  provides?: readonly CapabilityToken[]
  requires?: KernelModuleDefinition['manifest']['requires']
  optionalRequires?: KernelModuleDefinition['manifest']['optionalRequires']
  permissions?: readonly string[]
  isolation?: KernelModuleIsolation
  activate?: KernelModuleDefinition['activate']
}): KernelModuleDefinition {
  return {
    manifest: {
      id: options.id,
      version: options.version ?? '1.0.0',
      apiVersion: 1,
      provides: options.provides ?? [],
      requires: options.requires ?? [],
      optionalRequires: options.optionalRequires ?? [],
      permissions: options.permissions ?? [],
      isolation: options.isolation ?? 'in-process',
    },
    activate: options.activate ?? (() => {}),
  }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('KernelModuleHost', () => {
  for (const phase of ['activate', 'ready'] as const) {
    test(`startup cancellation waits for cooperative ${phase} cleanup`, async () => {
      const host = new KernelModuleHost({ apiVersion: 1 })
      let enter!: () => void
      const entered = new Promise<void>((resolve) => {
        enter = resolve
      })
      let release!: () => void
      const cleanup = new Promise<void>((resolve) => {
        release = resolve
      })
      let closing: Promise<void> | undefined
      let cancelled = false
      let disposed = 0
      let laterReady = 0
      host.registerModule(
        moduleDefinition({
          id: 'module.startup-cancellation',
          activate: async (context) => {
            const cooperate = async () => {
              enter()
              // 同步重入关闭也必须看见完整的 start Promise。
              if (phase === 'activate') closing = host.dispose()
              await new Promise<void>((resolve) => {
                context.signal.addEventListener(
                  'abort',
                  () => {
                    cancelled = true
                    resolve()
                  },
                  { once: true }
                )
                if (context.signal.aborted) {
                  cancelled = true
                  resolve()
                }
              })
              await cleanup
            }
            if (phase === 'activate') await cooperate()
            return {
              ready: phase === 'ready' ? cooperate : undefined,
              dispose: () => {
                disposed++
              },
            }
          },
        })
      )
      host.registerModule(
        moduleDefinition({
          id: 'module.zz-later',
          activate: () => ({
            ready: () => {
              laterReady++
            },
          }),
        })
      )
      const starting = host.start().catch((error: unknown) => error)
      await entered
      closing ??= host.dispose()
      let closed = false
      void closing.then(() => {
        closed = true
      })
      try {
        await Promise.resolve()
        expect(cancelled).toBe(true)
        expect(closed).toBe(false)
      } finally {
        release()
        await closing
      }
      expect(await starting).toMatchObject({ code: 'MODULE_STATE' })
      expect(disposed).toBe(1)
      expect(laterReady).toBe(0)
    })
  }

  test('startup cancellation owns a late lifecycle and never activates the next module', async () => {
    const host = new KernelModuleHost({ apiVersion: 1 })
    let enter!: () => void
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    let releaseActivate!: () => void
    const activating = new Promise<void>((resolve) => {
      releaseActivate = resolve
    })
    let enterDispose!: () => void
    const disposing = new Promise<void>((resolve) => {
      enterDispose = resolve
    })
    let releaseDispose!: () => void
    const cleanup = new Promise<void>((resolve) => {
      releaseDispose = resolve
    })
    let disposals = 0
    let laterActivations = 0
    host.registerModule(
      moduleDefinition({
        id: 'module.late-start',
        activate: async () => {
          enter()
          await activating
          return {
            dispose: async () => {
              disposals++
              enterDispose()
              await cleanup
            },
          }
        },
      })
    )
    host.registerModule(
      moduleDefinition({
        id: 'module.zz-later',
        activate: () => {
          laterActivations++
        },
      })
    )
    const starting = host.start().catch((error: unknown) => error)
    await entered
    const closing = host.dispose()
    let closed = false
    void closing.then(() => {
      closed = true
    })
    try {
      releaseActivate()
      await disposing
      expect(closed).toBe(false)
      expect(laterActivations).toBe(0)
    } finally {
      releaseActivate()
      releaseDispose()
      await closing
    }
    expect(await starting).toMatchObject({ code: 'MODULE_STATE' })
    expect(disposals).toBe(1)
  })

  test('captures the registered activate function with its original definition receiver', async () => {
    const host = new KernelModuleHost({ apiVersion: 1 })
    const calls: string[] = []
    const definition = {
      ...moduleDefinition({ id: 'module.captured-entry' }),
      activate(this: KernelModuleDefinition) {
        expect(this).toBe(definition)
        calls.push('registered')
      },
    }
    host.registerModule(definition)
    Reflect.set(definition, 'activate', () => calls.push('replacement'))

    await host.start()
    expect(calls).toEqual(['registered'])
    await host.dispose()
  })

  test('rejects malformed required and absent optional ranges at registration', () => {
    for (const field of ['requires', 'optionalRequires'] as const) {
      for (const versionRange of ['', '* || nonsense', '<0.0.0 nonsense']) {
        const host = new KernelModuleHost({ apiVersion: 1 })
        expect(() =>
          host.registerModule(
            moduleDefinition({
              id: 'module.invalid-range',
              [field]: [{ id: 'absent.capability', versionRange }],
            })
          )
        ).toThrow(
          expect.objectContaining({
            code: 'INVALID_VERSION_RANGE',
            details: { source: versionRange },
          })
        )
        expect(host.listModules()).toEqual([])
      }
    }
  })

  test('owns immutable health snapshots without freezing the module diagnostics', async () => {
    const host = new KernelModuleHost({ apiVersion: 1 })
    const health = {
      status: 'degraded' as const,
      message: 'waiting',
      details: { queue: { depth: 3 }, attempts: [{ state: 'waiting' }] },
    }
    host.registerModule(
      moduleDefinition({
        id: 'module.health-snapshot',
        activate: () => ({ health: () => health }),
      })
    )
    await host.start()
    const first = (await host.checkHealth())[0]!
    const firstValue = structuredClone(first.health)
    expect(first.health).not.toBe(health)
    expect(Object.isFrozen(health.details.queue)).toBe(false)
    expect(Reflect.set(first.health, 'message', 'tampered')).toBe(false)
    expect(Reflect.set(first.health.details!.queue as object, 'depth', 100)).toBe(false)
    expect(Object.isFrozen(first.health.details!.attempts)).toBe(true)
    expect(host.getModule('module.health-snapshot')!.health).toBe(first.health)
    expect(host.describeComposition().modules[0]!.health).toBe(first.health)

    health.message = 'running'
    health.details.queue.depth = 4
    health.details.attempts[0]!.state = 'running'
    expect(first.health).toEqual(firstValue)
    const second = (await host.checkHealth())[0]!
    expect(second.health).toEqual(health)
    expect(second.health).not.toBe(first.health)
    expect(first.health).toEqual(firstValue)
    await host.dispose()
  })

  test('invalid JSON health becomes a frozen failure without breaking composition diagnostics', async () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    for (const details of [{ value: Number.POSITIVE_INFINITY }, { value: () => 1 }, circular]) {
      const host = new KernelModuleHost({ apiVersion: 1 })
      host.registerModule(
        moduleDefinition({
          id: 'module.invalid-health',
          activate: () => ({ health: () => ({ status: 'healthy', details }) }),
        })
      )
      await host.start()
      const snapshot = (await host.checkHealth())[0]!
      expect(snapshot.status).toBe('ready')
      expect(snapshot.health.status).toBe('unhealthy')
      expect(Object.isFrozen(snapshot.health)).toBe(true)
      expect(() => JSON.stringify(host.describeComposition())).not.toThrow()
      await host.dispose()
    }
  })

  test('projects a deterministic read-only composition snapshot before and after activation', async () => {
    const host = new KernelModuleHost({ apiVersion: 1 })
    host.registerModules([
      moduleDefinition({
        id: 'module.consumer',
        requires: [{ id: ValueCapability.id, versionRange: '^1.0.0' }],
      }),
      moduleDefinition({
        id: 'module.provider',
        provides: [ValueCapability],
        permissions: ['fs:read'],
        activate(context) {
          context.registerService(ValueCapability, { read: () => 'ready' })
        },
      }),
    ])

    const before = host.describeComposition()
    expect(before.schemaVersion).toBe(1)
    expect(before.moduleOrder).toEqual(['module.provider', 'module.consumer'])
    expect(before.modules.map((module) => module.manifest.id)).toEqual([
      'module.consumer',
      'module.provider',
    ])
    expect(before.capabilities).toEqual([
      {
        id: ValueCapability.id,
        version: ValueCapability.version,
        providerModuleId: 'module.provider',
        active: false,
        activeGeneration: null,
      },
    ])

    await host.start()
    const active = host.describeComposition()
    expect(active.capabilities[0]).toMatchObject({ active: true, activeGeneration: 1 })
    expect(active.modules.find((module) => module.manifest.id === 'module.provider')).toMatchObject(
      { status: 'ready', generation: 1 }
    )
    expect(Object.isFrozen(active)).toBeTrue()
    expect(Object.isFrozen(active.moduleOrder)).toBeTrue()
    expect(JSON.parse(JSON.stringify(active))).toEqual(active)
  })

  test('resolves and starts dependencies deterministically', async () => {
    const activationOrder: string[] = []
    const host = new KernelModuleHost({ apiVersion: 1 })
    host.registerModules([
      moduleDefinition({
        id: 'module.z-consumer',
        requires: [{ id: ValueCapability.id, versionRange: '^1.0.0' }],
        activate(context) {
          activationOrder.push(context.moduleId)
          expect(context.services.get(ValueCapability).read()).toBe('ready')
        },
      }),
      moduleDefinition({
        id: 'module.b-independent',
        activate(context) {
          activationOrder.push(context.moduleId)
        },
      }),
      moduleDefinition({
        id: 'module.a-provider',
        provides: [ValueCapability],
        activate(context) {
          activationOrder.push(context.moduleId)
          context.registerService(ValueCapability, { read: () => 'ready' })
        },
      }),
    ])

    expect(host.resolvePlan().order).toEqual([
      'module.a-provider',
      'module.b-independent',
      'module.z-consumer',
    ])
    await host.start()

    expect(activationOrder).toEqual([
      'module.a-provider',
      'module.b-independent',
      'module.z-consumer',
    ])
    expect(host.getService(ValueCapability).read()).toBe('ready')
  })

  test('serializes lifecycle and rejects modules registered after start begins', async () => {
    let enterReady!: () => void
    const readyEntered = new Promise<void>((resolve) => {
      enterReady = resolve
    })
    let finishReady!: () => void
    const readyGate = new Promise<void>((resolve) => {
      finishReady = resolve
    })
    let activationCount = 0
    let disposalCount = 0
    const host = new KernelModuleHost({ apiVersion: 1 })
    host.registerModule(
      moduleDefinition({
        id: 'module.concurrent-lifecycle',
        provides: [ValueCapability],
        activate(context) {
          activationCount += 1
          context.registerService(ValueCapability, { read: () => 'ready' })
          return {
            ready: () => {
              enterReady()
              return readyGate
            },
            dispose: () => {
              disposalCount += 1
            },
          }
        },
      })
    )

    const firstStart = host.start()
    const secondStart = host.start()
    expect(secondStart).toBe(firstStart)
    expect(() => host.registerModule(moduleDefinition({ id: 'module.late' }))).toThrow(KernelError)

    await readyEntered
    const firstDispose = host.dispose()
    const secondDispose = host.dispose()
    expect(secondDispose).toBe(firstDispose)
    finishReady()
    await Promise.all([expect(firstStart).rejects.toThrow('ready 阶段失败'), firstDispose])

    expect(activationCount).toBe(1)
    expect(disposalCount).toBe(1)
    expect(host.getOptionalService(ValueCapability)).toBeUndefined()
    expect(() => host.start()).toThrow(KernelError)
  })

  test('uses optional capabilities when compatible and ignores them when absent', () => {
    const host = new KernelModuleHost({ apiVersion: 1 })
    host.registerModules([
      moduleDefinition({
        id: 'module.a-consumer',
        optionalRequires: [
          { id: ValueCapability.id, versionRange: '^1.0.0' },
          { id: 'test.absent' },
        ],
      }),
      moduleDefinition({
        id: 'module.z-provider',
        provides: [ValueCapability],
      }),
    ])

    expect(host.resolvePlan().order).toEqual(['module.z-provider', 'module.a-consumer'])
  })

  test('delivers attributed events and removes subscriptions on disposal', async () => {
    const received: string[] = []
    const host = new KernelModuleHost({ apiVersion: 1 })
    host.registerModules([
      moduleDefinition({
        id: 'module.publisher',
        provides: [ValueCapability],
        activate(context) {
          context.registerService(ValueCapability, { read: () => 'value' })
          return {
            ready: async () => {
              await context.events.publish('test.changed', 'payload')
            },
          }
        },
      }),
      moduleDefinition({
        id: 'module.subscriber',
        requires: [{ id: ValueCapability.id }],
        activate(context) {
          context.events.subscribe<string>('test.changed', (event) => {
            received.push(`${event.sourceModuleId}:${event.sequence}:${event.payload}`)
          })
        },
      }),
    ])

    await host.start()
    expect(received).toEqual(['module.publisher:1:payload'])
    await host.dispose()
    expect(host.getOptionalService(ValueCapability)).toBeUndefined()
  })

  test('一个订阅者抛错不连累其余订阅者与发布方', async () => {
    const received: string[] = []
    const host = new KernelModuleHost({ apiVersion: 1 })
    let published = false
    host.registerModules([
      moduleDefinition({
        id: 'module.broken-subscriber',
        activate(context) {
          context.events.subscribe('test.changed', () => {
            throw new Error('订阅者自己炸了')
          })
        },
      }),
      moduleDefinition({
        id: 'module.good-subscriber',
        activate(context) {
          context.events.subscribe<string>('test.changed', (event) => {
            received.push(`${event.sourceModuleId}:${event.payload}`)
          })
        },
      }),
      moduleDefinition({
        id: 'module.publisher',
        provides: [ValueCapability],
        requires: [],
        activate(context) {
          context.registerService(ValueCapability, { read: () => 'value' })
          return {
            ready: async () => {
              await context.events.publish('test.changed', 'payload')
              published = true
            },
          }
        },
      }),
    ])

    await host.start()
    expect(published).toBeTrue()
    expect(received).toEqual(['module.publisher:payload'])
    await host.dispose()
  })

  test('rolls a failed ready phase back in reverse dependency order', async () => {
    const disposalOrder: string[] = []
    const host = new KernelModuleHost({ apiVersion: 1 })
    host.registerModules([
      moduleDefinition({
        id: 'module.provider',
        provides: [ValueCapability],
        activate(context) {
          context.registerService(ValueCapability, { read: () => 'value' })
          return {
            dispose: () => {
              disposalOrder.push(context.moduleId)
            },
          }
        },
      }),
      moduleDefinition({
        id: 'module.consumer',
        provides: [DerivedCapability],
        requires: [{ id: ValueCapability.id }],
        activate(context) {
          context.registerService(DerivedCapability, { read: () => 'derived' })
          return {
            ready: () => {
              throw new Error('not ready')
            },
            dispose: () => {
              disposalOrder.push(context.moduleId)
            },
          }
        },
      }),
    ])

    const failure = await host.start().catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(KernelError)
    expect((failure as KernelError).details.phase).toBe('ready')
    expect(disposalOrder).toEqual(['module.consumer', 'module.provider'])
    expect(host.getOptionalService(ValueCapability)).toBeUndefined()
    expect(host.getOptionalService(DerivedCapability)).toBeUndefined()
    expect(host.getModule('module.consumer')?.status).toBe('failed')
    expect(host.getModule('module.provider')?.status).toBe('disposed')
  })

  test('suspends and disposes consumers before providers', async () => {
    const lifecycleOrder: string[] = []
    const host = new KernelModuleHost({ apiVersion: 1 })
    host.registerModules([
      moduleDefinition({
        id: 'module.provider',
        provides: [ValueCapability],
        activate(context) {
          context.registerService(ValueCapability, { read: () => 'value' })
          return {
            suspend: () => {
              lifecycleOrder.push(`suspend:${context.moduleId}`)
            },
            dispose: () => {
              lifecycleOrder.push(`dispose:${context.moduleId}`)
            },
          }
        },
      }),
      moduleDefinition({
        id: 'module.consumer',
        requires: [{ id: ValueCapability.id }],
        activate(context) {
          return {
            suspend: () => {
              lifecycleOrder.push(`suspend:${context.moduleId}`)
            },
            dispose: () => {
              lifecycleOrder.push(`dispose:${context.moduleId}`)
            },
          }
        },
      }),
    ])

    await host.start()
    await host.suspend()
    await host.dispose()

    expect(lifecycleOrder).toEqual([
      'suspend:module.consumer',
      'suspend:module.provider',
      'dispose:module.consumer',
      'dispose:module.provider',
    ])
  })

  test('rejects missing, incompatible, duplicate, and cyclic graphs', () => {
    const missingHost = new KernelModuleHost({ apiVersion: 1 })
    missingHost.registerModule(
      moduleDefinition({
        id: 'module.missing',
        requires: [{ id: ValueCapability.id }],
      })
    )
    expectHostError(missingHost, 'MISSING_CAPABILITY')

    const compatibleHost = new KernelModuleHost({ apiVersion: 1 })
    compatibleHost.registerModules([
      moduleDefinition({
        id: 'module.provider',
        version: '9.0.0',
        provides: [CompatibleVersionCapability],
      }),
      moduleDefinition({
        id: 'module.consumer',
        version: '0.1.0',
        requires: [
          {
            id: CompatibleVersionCapability.id,
            versionRange: '^1.0.0',
          },
        ],
      }),
    ])
    expect(compatibleHost.resolvePlan().order).toEqual(['module.provider', 'module.consumer'])

    const incompatibleHost = new KernelModuleHost({ apiVersion: 1 })
    incompatibleHost.registerModules([
      moduleDefinition({
        id: 'module.provider',
        version: '9.0.0',
        provides: [IncompatibleVersionCapability],
      }),
      moduleDefinition({
        id: 'module.consumer',
        version: '0.1.0',
        requires: [
          {
            id: IncompatibleVersionCapability.id,
            versionRange: '^1.0.0',
          },
        ],
      }),
    ])
    expectHostError(incompatibleHost, 'VERSION_MISMATCH')

    const duplicateHost = new KernelModuleHost({ apiVersion: 1 })
    duplicateHost.registerModules([
      moduleDefinition({
        id: 'module.first',
        provides: [ValueCapability],
      }),
      moduleDefinition({
        id: 'module.second',
        provides: [ValueCapability],
      }),
    ])
    expectHostError(duplicateHost, 'DUPLICATE_CAPABILITY')

    const cyclicHost = new KernelModuleHost({ apiVersion: 1 })
    cyclicHost.registerModules([
      moduleDefinition({
        id: 'module.first',
        provides: [ValueCapability],
        requires: [{ id: DerivedCapability.id }],
      }),
      moduleDefinition({
        id: 'module.second',
        provides: [DerivedCapability],
        requires: [{ id: ValueCapability.id }],
      }),
    ])
    expectHostError(cyclicHost, 'CYCLIC_DEPENDENCY')
  })

  test('blocks hidden service dependencies and undeclared providers', async () => {
    const hiddenConsumerHost = new KernelModuleHost({ apiVersion: 1 })
    hiddenConsumerHost.registerModules([
      moduleDefinition({
        id: 'module.provider',
        provides: [ValueCapability],
        activate(context) {
          context.registerService(ValueCapability, { read: () => 'value' })
        },
      }),
      moduleDefinition({
        id: 'module.consumer',
        activate(context) {
          context.services.get(ValueCapability)
        },
      }),
    ])

    const hiddenFailure = await hiddenConsumerHost.start().catch((error: unknown) => error)
    expect(hiddenFailure).toBeInstanceOf(KernelError)
    expect((hiddenFailure as KernelError).cause).toBeInstanceOf(KernelError)
    expect(((hiddenFailure as KernelError).cause as KernelError).code).toBe(
      'UNDECLARED_CAPABILITY_ACCESS'
    )

    const undeclaredProviderHost = new KernelModuleHost({ apiVersion: 1 })
    undeclaredProviderHost.registerModule(
      moduleDefinition({
        id: 'module.invalid-provider',
        activate(context) {
          context.registerService(ValueCapability, { read: () => 'value' })
        },
      })
    )
    const providerFailure = await undeclaredProviderHost.start().catch((error: unknown) => error)
    expect(providerFailure).toBeInstanceOf(KernelError)
    expect(((providerFailure as KernelError).cause as KernelError).code).toBe(
      'UNDECLARED_CAPABILITY_PROVIDER'
    )

    const wrongVersionToken = kernelModules.token<ValueService>(ValueCapability.id, '1.1.0')
    const wrongVersionHost = new KernelModuleHost({ apiVersion: 1 })
    wrongVersionHost.registerModule(
      moduleDefinition({
        id: 'module.wrong-version',
        provides: [ValueCapability],
        activate(context) {
          context.registerService(wrongVersionToken, {
            read: () => 'wrong-version',
          })
        },
      })
    )
    const wrongVersionFailure = await wrongVersionHost.start().catch((error: unknown) => error)
    expect(((wrongVersionFailure as KernelError).cause as KernelError).code).toBe(
      'UNDECLARED_CAPABILITY_PROVIDER'
    )
  })

  test('reports module health without interpreting capability details', async () => {
    const host = new KernelModuleHost({ apiVersion: 1 })
    host.registerModule(
      moduleDefinition({
        id: 'module.health',
        activate() {
          return {
            health: () => ({
              status: 'degraded',
              details: { queueDepth: 3 },
            }),
          }
        },
      })
    )

    await host.start()
    const snapshots = await host.checkHealth()

    expect(snapshots[0]?.health).toEqual({
      status: 'degraded',
      details: { queueDepth: 3 },
    })
  })

  test('invalidates captured module contexts and never disposes twice', async () => {
    let capturedContext: KernelModuleActivateContext | undefined
    let disposeCount = 0
    const host = new KernelModuleHost({ apiVersion: 1 })
    host.registerModule(
      moduleDefinition({
        id: 'module.context',
        provides: [ValueCapability],
        activate(context) {
          capturedContext = context
          context.registerService(ValueCapability, { read: () => 'value' })
          return {
            ready: () => {
              throw new Error('ready failed')
            },
            dispose: () => {
              disposeCount += 1
            },
          }
        },
      })
    )

    await host.start().catch(() => undefined)
    expect(() =>
      capturedContext?.registerService(ValueCapability, { read: () => 'resurrected' })
    ).toThrow(KernelError)
    await host.dispose()

    expect(disposeCount).toBe(1)
    expect(host.getOptionalService(ValueCapability)).toBeUndefined()
  })

  test('revokes old generations while retaining namespaced module state', async () => {
    let originalContext: KernelModuleActivateContext | undefined
    const host = new KernelModuleHost({ apiVersion: 1 })
    host.registerModule(
      moduleDefinition({
        id: 'module.replaceable',
        provides: [ValueCapability],
        async activate(context) {
          originalContext = context
          await context.state.set('counter', 1)
          context.registerService(ValueCapability, { read: () => 'v1' })
        },
      })
    )

    await host.start()
    const oldHandle = host.getServiceHandle(ValueCapability)
    const oldService = oldHandle.get()
    expect(oldService.read()).toBe('v1')

    await host.replaceModule(
      moduleDefinition({
        id: 'module.replaceable',
        version: '1.1.0',
        provides: [ValueCapability],
        async activate(context) {
          const previous = await context.state.get<number>('counter')
          context.registerService(ValueCapability, {
            read: () => `v2:${previous}`,
          })
        },
      })
    )

    expect(host.getModule('module.replaceable')?.generation).toBe(2)
    expect(host.getService(ValueCapability).read()).toBe('v2:1')
    expect(oldHandle.isActive()).toBe(false)
    expect(() => oldHandle.get()).toThrow(KernelError)
    expect(() => oldService.read()).toThrow(KernelError)
    await expect(originalContext!.state.get('counter')).rejects.toBeInstanceOf(KernelError)
  })

  test('module permission view cannot name a caller other than itself', async () => {
    const requests: Array<Record<string, unknown>> = []
    const host = new KernelModuleHost({
      apiVersion: 1,
      permissionBroker: {
        request: async (request) => {
          requests.push({ ...request })
          return { status: 'granted' }
        },
      },
    })
    host.registerModule(
      moduleDefinition({
        id: 'module.impersonator',
        permissions: ['fs:read'],
        async activate(context) {
          await context.permissions.request({
            permission: 'fs:read',
            reason: 'probe',
            // 模块在 JS 里多塞的字段：宿主专用的 callerModuleId 绝不能原样透传。
            ...({ callerModuleId: 'someone.else' } as Record<string, unknown>),
          })
        },
      })
    )

    await host.start()

    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      permission: 'fs:read',
      reason: 'probe',
      moduleId: 'module.impersonator',
      generation: 1,
    })
    expect(requests[0]?.callerModuleId).toBeUndefined()
  })

  test('a failing old-generation dispose never keeps the old service live', async () => {
    const host = new KernelModuleHost({
      apiVersion: 1,
      permissionBroker: {
        request: async () => ({ status: 'granted' }),
      },
    })
    let disposeCalls = 0
    host.registerModule(
      moduleDefinition({
        id: 'module.dispose-boom',
        permissions: ['use'],
        provides: [ValueCapability],
        activate(context) {
          context.registerService(ValueCapability, { read: () => 'v1' })
          return {
            dispose: () => {
              disposeCalls += 1
              throw new Error('dispose boom')
            },
          }
        },
      })
    )
    await host.start()

    // 替换本身是成功的：旧代释放失败只是旧代的事，不该把新代一起拖走。
    await host.replaceModule(
      moduleDefinition({
        id: 'module.dispose-boom',
        version: '2.0.0',
        permissions: ['use'],
        provides: [ValueCapability],
        activate(context) {
          context.registerService(ValueCapability, { read: () => 'v2' })
        },
      })
    )

    expect(disposeCalls).toBe(1)
    expect(host.getModule('module.dispose-boom')).toMatchObject({
      generation: 2,
      status: 'ready',
    })
    // 旧代既不再可见，也不再能被授权。
    expect(host.getService(ValueCapability).read()).toBe('v2')
    const handle = host.getServiceHandle(ValueCapability)
    expect(handle.generation).toBe(2)
    await expect(
      host.requestCapabilityPermission(ValueCapability, { permission: 'use' })
    ).resolves.toMatchObject({ status: 'granted' })
  })

  test('composition snapshot still answers when the graph does not resolve', async () => {
    const host = new KernelModuleHost({ apiVersion: 1 })
    host.registerModule(
      moduleDefinition({
        id: 'module.needs-missing',
        requires: [{ id: 'test.missing', versionRange: '^1.0.0' }],
      })
    )

    // 依赖图不合法：resolvePlan 抛，快照照样给得出，并带上原因。
    expectHostError(host, 'MISSING_CAPABILITY')
    const degraded = host.describeComposition()
    expect(degraded.resolutionError).toContain('test.missing')
    expect(degraded.moduleOrder).toEqual(['module.needs-missing'])
    expect(degraded.modules.map((module) => module.manifest.id)).toEqual(['module.needs-missing'])
    expect(degraded.capabilities).toEqual([])
    expect(JSON.parse(JSON.stringify(degraded))).toEqual(degraded)

    await host.start().catch(() => undefined)
    await host.dispose()
    // dispose 之后也不抛：宿主降级后正是要看它。
    expect(host.describeComposition().resolutionError).toContain('test.missing')
  })

  test('leases frozen services without violating Proxy invariants', async () => {
    const host = new KernelModuleHost({ apiVersion: 1 })
    host.registerModule(
      moduleDefinition({
        id: 'module.frozen-service',
        provides: [ValueCapability],
        activate(context) {
          context.registerService(ValueCapability, Object.freeze({ read: () => 'frozen' }))
        },
      })
    )

    await host.start()
    const handle = host.getServiceHandle(ValueCapability)
    const service = handle.get()

    expect(service.read()).toBe('frozen')
    expect(Object.keys(service)).toEqual([])
    expect(Object.getOwnPropertyDescriptor(service, 'read')).toBeUndefined()

    await host.dispose()
    expect(handle.isActive()).toBeFalse()
    expect(() => service.read()).toThrow(KernelError)
  })

  test('keeps the current graph live when a staged replacement fails', async () => {
    let replacementContext: KernelModuleActivateContext | undefined
    const deliveredEvents: string[] = []
    const host = new KernelModuleHost({ apiVersion: 1 })
    host.subscribe<string>('replacement.ready', (event) => {
      deliveredEvents.push(event.payload)
    })
    host.registerModule(
      moduleDefinition({
        id: 'module.atomic-replace',
        provides: [ValueCapability],
        activate(context) {
          context.registerService(ValueCapability, { read: () => 'stable' })
        },
      })
    )
    await host.start()
    const stableService = host.getService(ValueCapability)

    const failure = await host
      .replaceModule(
        moduleDefinition({
          id: 'module.atomic-replace',
          version: '2.0.0',
          provides: [ValueCapability],
          activate(context) {
            replacementContext = context
            context.registerService(ValueCapability, { read: () => 'broken' })
            return {
              async ready() {
                await context.events.publish('replacement.ready', 'staged')
                throw new Error('replacement failed')
              },
            }
          },
        })
      )
      .catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(KernelError)
    expect(host.getModule('module.atomic-replace')?.generation).toBe(1)
    expect(host.getModule('module.atomic-replace')?.status).toBe('ready')
    expect(host.getService(ValueCapability).read()).toBe('stable')
    expect(stableService.read()).toBe('stable')
    expect(deliveredEvents).toEqual([])
    expect(() =>
      replacementContext?.registerService(ValueCapability, { read: () => 'resurrected' })
    ).toThrow(KernelError)
  })

  test('replacement admission captures its manifest and activate receiver before deferring', async () => {
    const host = new KernelModuleHost({ apiVersion: 1 })
    host.registerModule(
      moduleDefinition({ id: 'module.captured-replacement', provides: [ValueCapability] })
    )
    await host.start()
    let original = 0
    let changed = 0
    const definition = {
      ...moduleDefinition({
        id: 'module.captured-replacement',
        version: '2.0.0',
        provides: [ValueCapability],
      }),
      activate(this: KernelModuleDefinition, context: KernelModuleActivateContext) {
        expect(this).toBe(definition)
        expect(context.moduleId).toBe('module.captured-replacement')
        original++
        context.registerService(ValueCapability, { read: () => 'captured' })
      },
    }
    const replacing = host.replaceModule(definition)
    Reflect.set(definition.manifest, 'id', 'module.changed-replacement')
    Reflect.set(definition.manifest, 'version', '9.0.0')
    Reflect.set(definition.manifest.provides, '0', DerivedCapability)
    Reflect.set(definition, 'activate', () => {
      changed++
    })
    try {
      await replacing
      expect(original).toBe(1)
      expect(changed).toBe(0)
      expect(host.getModule('module.changed-replacement')).toBeUndefined()
      expect(host.getModule('module.captured-replacement')).toMatchObject({
        generation: 2,
        manifest: { version: '2.0.0' },
      })
      expect(host.getService(ValueCapability).read()).toBe('captured')
    } finally {
      await host.dispose()
    }
  })

  test('same-module replacement conflicts until ready, rollback and old disposal really settle', async () => {
    for (const phase of ['ready', 'rollback', 'old-dispose'] as const) {
      const entered = deferred()
      const cleanup = deferred()
      const host = new KernelModuleHost({ apiVersion: 1 })
      let oldDisposed = 0
      let replacementDisposed = 0
      let duplicateActivations = 0
      let settled = false
      host.registerModule(
        moduleDefinition({
          id: 'module.exclusive-replacement',
          provides: [ValueCapability],
          activate(context) {
            context.registerService(ValueCapability, { read: () => 'old' })
            return {
              async dispose() {
                if (phase === 'old-dispose') {
                  entered.resolve()
                  await cleanup.promise
                }
                oldDisposed++
              },
            }
          },
        })
      )
      await host.start()
      const originalHandle = host.getServiceHandle(ValueCapability)
      const replacing = host
        .replaceModule(
          moduleDefinition({
            id: 'module.exclusive-replacement',
            version: '2.0.0',
            provides: [ValueCapability],
            activate(context) {
              context.registerService(ValueCapability, { read: () => 'accepted' })
              return {
                async ready() {
                  if (phase === 'ready') {
                    entered.resolve()
                    await cleanup.promise
                  }
                  if (phase === 'rollback') throw new Error('fixture replacement rejected')
                },
                async dispose() {
                  if (phase === 'rollback') {
                    entered.resolve()
                    await cleanup.promise
                  }
                  replacementDisposed++
                },
              }
            },
          })
        )
        .then(
          () => {
            settled = true
            return undefined
          },
          (error: unknown) => {
            settled = true
            return error
          }
        )
      const duplicate = () =>
        host.replaceModule(
          moduleDefinition({
            id: 'module.exclusive-replacement',
            version: '3.0.0',
            provides: [ValueCapability],
            activate() {
              duplicateActivations++
              throw new Error('duplicate must not activate')
            },
          })
        )
      try {
        // 还没进入 activate 的微任务时就已经占有同一 moduleId。
        await expect(duplicate()).rejects.toMatchObject({ code: 'CONFLICT' })
        await entered.promise
        expect(settled).toBe(false)
        await expect(duplicate()).rejects.toMatchObject({ code: 'CONFLICT' })
        expect(duplicateActivations).toBe(0)
        expect(originalHandle.isActive()).toBe(phase !== 'old-dispose')
        expect(host.getService(ValueCapability).read()).toBe(
          phase === 'old-dispose' ? 'accepted' : 'old'
        )
        cleanup.resolve()
        const outcome = await replacing
        if (phase === 'rollback') expect(outcome).toBeInstanceOf(KernelError)
        else expect(outcome).toBeUndefined()
        await host.replaceModule(
          moduleDefinition({
            id: 'module.exclusive-replacement',
            version: '4.0.0',
            provides: [ValueCapability],
            activate(context) {
              context.registerService(ValueCapability, { read: () => 'final' })
            },
          })
        )
        expect(host.getModule('module.exclusive-replacement')!.generation).toBe(
          phase === 'rollback' ? 2 : 3
        )
        expect(host.getService(ValueCapability).read()).toBe('final')
        expect(oldDisposed).toBe(1)
        expect(replacementDisposed).toBe(1)
      } finally {
        cleanup.resolve()
        await replacing
        await host.dispose()
      }
    }
  })

  test('different-module replacements run together and dispose drains every real rollback', async () => {
    const host = new KernelModuleHost({ apiVersion: 1 })
    const replacements = [ValueCapability, DerivedCapability].map((capability, index) => ({
      capability,
      id: `module.parallel-replacement-${index}`,
      ready: deferred(),
      releaseReady: deferred(),
      cleanup: deferred(),
      releaseCleanup: deferred(),
      context: undefined as KernelModuleActivateContext | undefined,
      oldDisposed: 0,
      newDisposed: 0,
    }))
    for (const item of replacements)
      host.registerModule(
        moduleDefinition({
          id: item.id,
          provides: [item.capability],
          activate(context) {
            context.registerService(item.capability, { read: () => 'old' })
            return {
              dispose() {
                item.oldDisposed++
              },
            }
          },
        })
      )
    await host.start()
    const running = replacements.map((item) =>
      host
        .replaceModule(
          moduleDefinition({
            id: item.id,
            version: '2.0.0',
            provides: [item.capability],
            activate(context) {
              item.context = context
              context.registerService(item.capability, { read: () => 'new' })
              return {
                async ready() {
                  item.ready.resolve()
                  await item.releaseReady.promise
                },
                async dispose() {
                  item.cleanup.resolve()
                  await item.releaseCleanup.promise
                  item.newDisposed++
                },
              }
            },
          })
        )
        .catch((error: unknown) => error)
    )
    let closing: Promise<void> | undefined
    let closed = false
    try {
      await Promise.all(replacements.map((item) => item.ready.promise))
      expect(replacements.map((item) => host.getService(item.capability).read())).toEqual([
        'old',
        'old',
      ])
      closing = host.dispose().then(() => {
        closed = true
      })
      await Promise.resolve()
      expect(replacements.every((item) => item.context!.signal.aborted)).toBe(true)
      expect(closed).toBe(false)
      for (const item of replacements) item.releaseReady.resolve()
      await Promise.all(replacements.map((item) => item.cleanup.promise))
      expect(closed).toBe(false)
      replacements[0]!.releaseCleanup.resolve()
      expect(await running[0]).toBeInstanceOf(KernelError)
      expect(closed).toBe(false)
      replacements[1]!.releaseCleanup.resolve()
      expect(await running[1]).toBeInstanceOf(KernelError)
      await closing
      expect(replacements.map((item) => [item.oldDisposed, item.newDisposed])).toEqual([
        [1, 1],
        [1, 1],
      ])
      expect(host.getOptionalService(ValueCapability)).toBeUndefined()
      expect(host.getOptionalService(DerivedCapability)).toBeUndefined()
    } finally {
      for (const item of replacements) {
        item.releaseReady.resolve()
        item.releaseCleanup.resolve()
      }
      await Promise.all(running)
      await (closing ?? host.dispose())
    }
  })

  test('dispose drains admitted replacements during ready and old-generation cleanup', async () => {
    for (const phase of ['ready', 'old-dispose'] as const) {
      let enter!: () => void
      let release!: () => void
      const entered = new Promise<void>((resolve) => {
        enter = resolve
      })
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let replacementContext: KernelModuleActivateContext | undefined
      let oldDisposed = 0
      let newDisposed = 0
      const host = new KernelModuleHost({ apiVersion: 1 })
      host.registerModule(
        moduleDefinition({
          id: 'module.closing-replacement',
          provides: [ValueCapability],
          activate(context) {
            context.registerService(ValueCapability, { read: () => 'old' })
            return {
              async dispose() {
                if (phase === 'old-dispose') {
                  enter()
                  await gate
                }
                oldDisposed++
              },
            }
          },
        })
      )
      await host.start()
      const replacing = host
        .replaceModule(
          moduleDefinition({
            id: 'module.closing-replacement',
            version: '2.0.0',
            provides: [ValueCapability],
            activate(context) {
              replacementContext = context
              context.registerService(ValueCapability, { read: () => 'new' })
              return {
                async ready() {
                  if (phase === 'ready') {
                    enter()
                    await gate
                  }
                },
                dispose() {
                  newDisposed++
                },
              }
            },
          })
        )
        .catch((error: unknown) => error)
      await entered
      let closed = false
      const closing = host.dispose().then(() => {
        closed = true
      })
      try {
        await Promise.resolve()
        expect(closed).toBe(false)
        expect(replacementContext!.signal.aborted).toBe(true)
        expect(newDisposed).toBe(0)
        release()
        const failure = await replacing
        await closing
        if (phase === 'ready') expect(failure).toBeInstanceOf(KernelError)
        else expect(failure).toBeUndefined()
        expect(oldDisposed).toBe(1)
        expect(newDisposed).toBe(1)
        expect(host.getOptionalService(ValueCapability)).toBeUndefined()
        expect(() =>
          replacementContext!.registerService(ValueCapability, { read: () => 'late' })
        ).toThrow(KernelError)
      } finally {
        release()
        await replacing
        await closing
      }
    }
  })

  test('rejects service resolution through the wrong capability version', async () => {
    const host = new KernelModuleHost({ apiVersion: 1 })
    host.registerModule(
      moduleDefinition({
        id: 'module.versioned-service',
        provides: [ValueCapability],
        activate(context) {
          context.registerService(ValueCapability, { read: () => 'value' })
        },
      })
    )
    await host.start()
    const wrongVersion = kernelModules.token<ValueService>(ValueCapability.id, '2.0.0')

    expect(host.getOptionalService(wrongVersion)).toBeUndefined()
    expect(() => host.getService(wrongVersion)).toThrow(KernelError)
  })

  test('denies permissions by default and binds broker identity in the host', async () => {
    const observedRequests: string[] = []
    const permissionBroker: KernelPermissionBroker = {
      request: async (request) => {
        observedRequests.push(`${request.moduleId}:${request.generation}:${request.permission}`)
        return { status: 'granted', grantId: 'grant-1' }
      },
    }
    let declaredStatus: string | undefined
    let undeclaredStatus: string | undefined
    const host = new KernelModuleHost({
      apiVersion: 1,
      permissionBroker,
    })
    host.registerModule(
      moduleDefinition({
        id: 'module.permission',
        provides: [ValueCapability],
        permissions: ['test.read'],
        async activate(context) {
          context.registerService(ValueCapability, { read: () => 'value' })
          declaredStatus = (await context.permissions.request({ permission: 'test.read' })).status
          undeclaredStatus = (await context.permissions.request({ permission: 'test.write' }))
            .status
        },
      })
    )

    await host.start()
    expect(declaredStatus).toBe('granted')
    expect(undeclaredStatus).toBe('denied')
    expect(
      await host.requestCapabilityPermission(ValueCapability, { permission: 'test.read' })
    ).toMatchObject({ status: 'granted' })
    expect(
      await host.requestCapabilityPermission(ValueCapability, { permission: 'test.write' })
    ).toMatchObject({ status: 'denied' })
    expect(observedRequests).toEqual([
      'module.permission:1:test.read',
      'module.permission:1:test.read',
    ])

    let defaultStatus: string | undefined
    const defaultHost = new KernelModuleHost({ apiVersion: 1 })
    defaultHost.registerModule(
      moduleDefinition({
        id: 'module.default-deny',
        permissions: ['test.read'],
        async activate(context) {
          defaultStatus = (await context.permissions.request({ permission: 'test.read' })).status
        },
      })
    )
    await defaultHost.start()
    expect(defaultStatus).toBe('denied')
  })

  test('requires isolation adapters and never invokes external modules locally', async () => {
    let localActivateCalled = false
    const missingAdapterHost = new KernelModuleHost({ apiVersion: 1 })
    missingAdapterHost.registerModule(
      moduleDefinition({
        id: 'module.external',
        isolation: 'remote',
        activate() {
          localActivateCalled = true
        },
      })
    )

    const missingFailure = await missingAdapterHost.start().catch((error: unknown) => error)
    expect(missingFailure).toBeInstanceOf(KernelError)
    expect(((missingFailure as KernelError).cause as KernelError).code).toBe(
      'MISSING_ISOLATION_ADAPTER'
    )
    expect(localActivateCalled).toBe(false)

    let adapterActivateCalled = false
    const adaptedHost = new KernelModuleHost({
      apiVersion: 1,
      isolationAdapters: [
        {
          isolation: 'remote',
          activate: (_module, context) => {
            adapterActivateCalled = true
            context.registerService(ValueCapability, {
              read: () => 'isolated',
            })
          },
        },
      ],
    })
    adaptedHost.registerModule(
      moduleDefinition({
        id: 'module.adapted',
        isolation: 'remote',
        provides: [ValueCapability],
        activate() {
          localActivateCalled = true
        },
      })
    )

    await adaptedHost.start()
    expect(adapterActivateCalled).toBe(true)
    expect(localActivateCalled).toBe(false)
    expect(adaptedHost.getService(ValueCapability).read()).toBe('isolated')
  })
})

function expectHostError(host: KernelModuleHost, code: KernelError['code']): void {
  try {
    host.resolvePlan()
    throw new Error('Expected host plan to fail')
  } catch (error) {
    expect(error).toBeInstanceOf(KernelError)
    expect((error as KernelError).code).toBe(code)
  }
}
