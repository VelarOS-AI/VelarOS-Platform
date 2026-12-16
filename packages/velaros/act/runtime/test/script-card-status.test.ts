import { expect, test } from 'bun:test'

import { scriptCardStatus } from '../utils/script-card-status.js'

const call = (status: string) => ({ status }) as never

test('a settled summary wins over the calls', () => {
  expect(scriptCardStatus({ status: 'succeeded', failure: null }, [call('failed')])).toBe(
    'succeeded'
  )
  expect(scriptCardStatus({ status: 'failed', failure: null }, [])).toBe('failed')
})

test('an unknown summary falls back to the failures first', () => {
  expect(
    scriptCardStatus(
      { status: 'unknown', failure: { code: 'SCRIPT_CHECK', message: 'x', line: 1 } },
      []
    )
  ).toBe('failed')
  expect(scriptCardStatus({ status: 'unknown', failure: null }, [call('failed')])).toBe('failed')
})

test('pending or cancelled calls stop before the success fallback', () => {
  expect(scriptCardStatus({ status: 'unknown', failure: null }, [call('pending')])).toBe(
    'cancelled'
  )
  expect(
    scriptCardStatus({ status: 'unknown', failure: null }, [call('succeeded'), call('cancelled')])
  ).toBe('cancelled')
})

test('an unknown summary with only successful calls is a success', () => {
  expect(scriptCardStatus({ status: 'unknown', failure: null }, [])).toBe('succeeded')
  expect(scriptCardStatus({ status: 'unknown', failure: null }, [call('succeeded')])).toBe(
    'succeeded'
  )
})
