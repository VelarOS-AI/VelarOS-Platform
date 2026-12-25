import assert from 'node:assert/strict'
import test from 'node:test'
import { readRelease, readCandidate } from '../../host-build/lib/consumer.mjs'
import { combination, assertAccepted, commands } from './accept-hosts.mjs'

const releases = ['velaros', 'capabilities', 'engineering', 'host-build', 'host-runtime', 'ui'].map(
  (name) => ({
    source: { sourceCommit: 'a'.repeat(40) },
    archives: [
      { entry: { name: '@velaros-ai/' + name, version: '1.0.0', sha256: 'a'.repeat(64) } },
    ],
  })
)
test('the compatibility set rejects split pairs, missing hosts and substituted archives', () => {
  const packages = combination(releases)
  assert.equal(packages.length, 6)
  assert.throws(() => combination(releases.slice(1)))
  const changed = structuredClone(releases)
  changed[0].archives[0].entry.version = '1.0.1'
  assert.throws(() => combination(changed))
  assert.throws(() => assertAccepted({ packages, hosts: {} }, releases))
  changed[1].archives[0].entry.version = '1.0.1'
  assert.throws(() => assertAccepted({ packages, hosts: {} }, changed), assert.AssertionError)
})
test('candidate selection cannot loosen ordinary sync or accept drafts', async () => {
  for (const [load, draft, prerelease] of [
    [readRelease, false, true],
    [readCandidate, false, false],
    [readCandidate, true, true],
  ])
    await assert.rejects(
      load('v1.2.3', async () => ({ tag_name: 'v1.2.3', draft, prerelease })),
      /Unexpected publication state/
    )
})

test('promotion requires the complete successful adapter plan on identical bytes', () => {
  const receipt = {
    packages: combination(releases),
    hosts: Object.fromEntries(
      ['desktop', 'workbench'].map((host) => [
        host,
        {
          commit: '1'.repeat(40),
          tests: commands(host).map((command) => ({ command, passed: true })),
        },
      ])
    ),
  }
  assertAccepted(receipt, releases)
  const mismatch = structuredClone(releases)
  mismatch.at(-1).archives[0].entry.sha256 = 'b'.repeat(64)
  assert.throws(() => assertAccepted(receipt, mismatch))
  receipt.hosts.workbench.tests[0].passed = false
  assert.throws(() => assertAccepted(receipt, releases))
  receipt.hosts.workbench.tests.shift()
  assert.throws(() => assertAccepted(receipt, releases))
})
