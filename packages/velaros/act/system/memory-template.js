import { output } from 'velaros'
import { memory } from 'velaros:system'

const { recall, save, remove } = memory

async function lookUpConvention(query) {
  output(await recall({ query }))
}

async function remember(text) {
  output(await save({ text }))
}

async function forget(id) {
  output(await remove({ id }))
}
