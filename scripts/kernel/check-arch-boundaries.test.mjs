import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { scanKernelImportBoundaries } from './check-arch-boundaries.mjs'

test('Kernel dependency boundaries follow syntax across line breaks', async (t) => {
  const repositoryRoot = await mkdtemp(join(tmpdir(), 'velaros-kernel-imports-'))
  t.after(() => rm(repositoryRoot, { recursive: true, force: true }))
  const sourceRoot = 'packages/kernel/src'
  const fixtures = {
    'contract/provides.ts': "export type {\n  Api,\n} from\n  '../impl/runtime/Kernel.js'\n",
    'contract/requires.ts': "import type {\n  Api,\n} from\n  '../impl/runtime/Kernel.js'\n",
    'impl/client/client.ts': [
      'const example = "from \'@velaros-ai/kernel\'"',
      'import type { Api } from',
      "  '@velaros-ai/kernel/serve'",
      'type Runtime = import(',
      "  '../runtime/Kernel.js'",
      ').Api',
    ].join('\n'),
  }
  for (const [file, text] of Object.entries(fixtures)) {
    const target = join(repositoryRoot, sourceRoot, file)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, text)
  }

  assert.deepEqual(
    scanKernelImportBoundaries(repositoryRoot).map(({ fingerprint }) => fingerprint),
    [
      `contracts-dependency-direction::${sourceRoot}/contract/requires.ts:1`,
      `client-dependency-direction::${sourceRoot}/impl/client/client.ts:2`,
      `client-dependency-direction::${sourceRoot}/impl/client/client.ts:4`,
    ]
  )
})
