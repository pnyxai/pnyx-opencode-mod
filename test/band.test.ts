import { expect, test } from 'bun:test'

import { firstLine, MODE_OPTIONS, plain, rowOptions, secondLine, typedOf } from '../src/band'
import { proposeMap } from '../src/map'
import { MODELS, SCORES } from './fixtures'
import { recommends } from './gateway-stub'
import { fakeOpenCode, resolveOn } from './harness'

const MAP = proposeMap(MODELS, SCORES)!

async function connected(stored: Record<string, unknown> = { map: MAP }) {
  const fake = fakeOpenCode({ stored })
  await fake.core.start()
  return fake
}

test('the first line reads as the original band', async () => {
  const fake = await connected()
  expect(plain(firstLine(fake.core.snapshot('ses_main'), 'claude-opus-5-5'))).toBe(
    ' PNYX   v9.9.9  Status: Connected  Mode: Ask  Model: Opus  Balance: $24.9600',
  )
})

test('the status, mode and model are painted', async () => {
  const fake = await connected()
  const pieces = firstLine(fake.core.snapshot('ses_main'), 'claude-opus-5-5')
  expect(pieces.find(piece => piece.text === 'Connected')?.color).toBe('green')
  expect(pieces.find(piece => piece.text === 'Ask')?.color).toBe('ask')
  expect(pieces.find(piece => piece.text === 'Opus')?.color).toBe('opus')
})

test('a missing key names how to set it, in red', async () => {
  const fake = fakeOpenCode({ token: '' })
  await fake.core.start()
  const pieces = firstLine(fake.core.snapshot('ses_main'), null)
  expect(plain(pieces)).toBe(' PNYX   v9.9.9  Status: API key required  │ set PNYX_TOKEN and restart OpenCode')
  expect(pieces.find(piece => piece.text === 'API key required')?.color).toBe('red')
})

test('a refusal links the portal', async () => {
  const fake = fakeOpenCode({
    stored: { map: MAP },
    routes: { models: { status: 402, body: { message: 'no budget available' } } },
  })
  await fake.core.start()
  expect(plain(firstLine(fake.core.snapshot('ses_main'), null))).toBe(
    ' PNYX   v9.9.9  Status: No balance (no budget available) · No traces will be recorded  │ app.pnyxai.com',
  )
})

test('the spend sits before the balance', async () => {
  const fake = await connected()
  fake.core.stepStarted('ses_main', 'm', 'claude-haiku-5-5', 0)
  await fake.core.stepEnded('m', { input: 1_000_000, output: 0, cache: { read: 0, write: 0 } }, 1, true)
  expect(plain(firstLine(fake.core.snapshot('ses_main'), 'claude-haiku-5-5'))).toEndWith(
    'Spent: $0.50 · Haiku 1 · Balance: $24.9600',
  )
})

test('the second line shows the last decision, its latency and how long ago', async () => {
  const fake = await connected()
  fake.routes.relay = recommends(MAP.opus!.supplier_string.replace('external_', ''))
  await resolveOn(fake)
  const now = fake.clock.now() + 15_000
  const pieces = secondLine(fake.core.snapshot('ses_main'), now)
  expect(plain(pieces)).toBe('  ↳ Confirms Opus · 0.0 s · 17 s ago')
  expect(pieces.find(piece => piece.text === ' · 0.0 s')?.color).toBe('green')
})

test('the second line counts the open question down', async () => {
  const fake = await connected()
  fake.routes.relay = recommends(MAP.haiku!.supplier_string.replace('external_', ''))
  fake.core.step('ses_main', true)
  void fake.core.resolve({
    sessionID: 'ses_main',
    kind: 'primary',
    model: { providerID: 'anthropic', id: 'claude-opus-5-5' },
  })
  await fake.clock.advance(0)
  const snapshot = fake.core.snapshot('ses_main')
  expect(plain(secondLine(snapshot, fake.clock.now() + 6_000))).toBe('  ↳ Recommends Haiku · switch from Opus? · 24 s')
  fake.core.seen(snapshot.asking!.id)
  fake.core.press(snapshot.asking!.id, 'no')
  await fake.clock.advance(0)
})

test('nothing on the second line before the first request', async () => {
  const fake = await connected()
  expect(secondLine(fake.core.snapshot('ses_main'), 0)).toEqual([])
})

test('/pnyx arguments: setup and a bare mode open dialogs, the rest goes to the server', () => {
  expect(typedOf('/pnyx setup')).toEqual({ kind: 'setup' })
  expect(typedOf('setup')).toEqual({ kind: 'setup' })
  expect(typedOf('/pnyx mode')).toEqual({ kind: 'mode' })
  expect(typedOf('/pnyx mode switch')).toEqual({ kind: 'server', args: 'mode switch' })
  expect(typedOf('/pnyx setup defaults')).toEqual({ kind: 'server', args: 'setup defaults' })
  expect(typedOf(undefined)).toEqual({ kind: 'server', args: '' })
  expect(typedOf('  /pnyx  off project ')).toEqual({ kind: 'server', args: 'off project' })
})

test('the mode picker offers the three modes', () => {
  expect(MODE_OPTIONS.map(option => option.value)).toEqual(['observe', 'ask', 'switch'])
})

test("a row's picker hides the models other rows took, and keeps a gone one", async () => {
  const fake = await connected()
  const { candidates } = fake.core.snapshot('ses_main')
  const haiku = rowOptions('haiku', MAP, candidates)
  expect(haiku[0]).toEqual({ title: 'no trace', value: null })
  const offered = haiku.map(option => option.value)
  expect(offered).toContain(MAP.haiku!.supplier_string)
  expect(offered).not.toContain(MAP.fable!.supplier_string)

  const gone = { ...MAP, sonnet: { model_name: 'old/model', supplier_string: 'external_old', max_model_len: 1 } }
  expect(rowOptions('sonnet', gone, candidates)[1]).toEqual({ title: 'old/model (gone)', value: 'external_old' })
})
