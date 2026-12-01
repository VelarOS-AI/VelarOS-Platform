import { output } from 'velaros'
import { materials } from 'velaros:system'

const { read, list, release } = materials

async function readOriginal(ref, pointer) {
  const page = await read({ ref, pointer })
  output(page.text)
}

async function findInput() {
  output(await list({ kind: 'inputs' }))
}

async function releaseSupersededResult(ref) {
  return release({ ref })
}
