import assert from 'node:assert/strict'
import { test } from 'node:test'

import * as modelPackage from '../../../packages/model/dist/index.js'
import { verifyCampaignDriver } from './model-driver.mjs'

test('campaign driver sends formal cache and reasoning fields on the real SDK wire', async () => {
  const original = globalThis.fetch
  assert.deepEqual(await verifyCampaignDriver(modelPackage), {
    provider: 'formal-model-composition',
    sessionKey: true,
    explicitBreakpoints: false,
  })
  assert.equal(globalThis.fetch, original)
})
