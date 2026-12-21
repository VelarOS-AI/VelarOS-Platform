import { output } from 'velaros'
import { memory } from 'velaros:system'

const { recall, save, remove } = memory

async function lookUpConvention(query, scope) {
  output(await recall({ query, scope }))
}

async function remember(text, scope) {
  output(await save({ text, scope }))
}

async function forget(id) {
  output(await remove({ id }))
}
