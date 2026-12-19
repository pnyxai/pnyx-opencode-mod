import { expect, test } from 'bun:test'

import { firstLine, mappingOf, MODE_OPTIONS, plain, proposalText, rowOptions, secondLine, typedOf } from '../src/band'
import { toMapped } from '../src/map'
import type { MappedModel } from '../src/types'
import { MODELS } from './fixtures'
import { recommends } from './gateway-stub'
import { fakeOpenCode, LOCALS, resolveOn } from './harness'

const pnyx = (name: string): MappedModel => toMapped(MODELS.find(one => one.model_name === name) as MappedModel)
/** The user's map for the harness's models, Haiku 5.5 and Opus 5.5 of anthropic. */
const MAP = {
  'anthropic/claude-haiku-5-5': pnyx('anthropic/claude-haiku-4.5'),
  'anthropic/claude-opus-5-5': pnyx('x-ai/grok-4.5'),
}

async function connected(stored: Record<string, unknown> = { map: MAP }) {
  const fake = fakeOpenCode({ stored })
  await fake.core.start()
  return fake
}

test('the first line reads as the original band', async () => {
  const fake = await connected()
  expect(plain(firstLine(fake.core.snapshot('ses_main'), 'claude-opus-5-5'))).toBe(
    ' PNYX   v9.9.9  Status: Connected  Mode: Ask  Model: Opus 5.5  Balance: $24.9600',
  )
})

test('the status and mode are painted, and the model, by its OpenCode name, is bold', async () => {
  const fake = await connected()
  const pieces = firstLine(fake.core.snapshot('ses_main'), 'claude-opus-5-5')
  expect(pieces.find(piece => piece.text === 'Connected')?.color).toBe('green')
  expect(pieces.find(piece => piece.text === 'Ask')?.color).toBe('ask')
  expect(pieces.find(piece => piece.text === 'Opus 5.5')?.bold).toBe(true)
  expect(plain(firstLine(fake.core.snapshot('ses_main'), 'gpt-unknown'))).toContain('Model: gpt-unknown')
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
  fake.core.stepStarted('ses_main', 'm', { providerID: 'anthropic', id: 'claude-haiku-5-5' }, 0)
  await fake.core.stepEnded('m', { input: 1_000_000, output: 0, cache: { read: 0, write: 0 } }, 1, true, 0.5)
  expect(plain(firstLine(fake.core.snapshot('ses_main'), 'claude-haiku-5-5'))).toEndWith(
    'Spent: $0.50 · Haiku 5.5 ×1 · Balance: $24.9600',
  )
})

test('the second line shows the last decision, its latency and how long ago', async () => {
  const fake = await connected()
  fake.routes.relay = recommends('grok-4.5')
  await resolveOn(fake)
  const now = fake.clock.now() + 15_000
  const pieces = secondLine(fake.core.snapshot('ses_main'), now)
  expect(plain(pieces)).toBe('  ↳ Confirms Opus 5.5 · 0.0 s · 17 s ago')
  expect(pieces.find(piece => piece.text === ' · 0.0 s')?.color).toBe('green')
})

test('the second line counts the open question down', async () => {
  const fake = await connected()
  fake.routes.relay = recommends('claude-haiku-4.5')
  fake.core.step('ses_main', true)
  void fake.core.resolve({
    sessionID: 'ses_main',
    kind: 'primary',
    model: { providerID: 'anthropic', id: 'claude-opus-5-5' },
  })
  await fake.clock.advance(0)
  const snapshot = fake.core.snapshot('ses_main')
  expect(plain(secondLine(snapshot, fake.clock.now() + 6_000))).toBe(
    '  ↳ Recommends Haiku 5.5 · switch from Opus 5.5? · 24 s',
  )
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

test("a model's picker offers the suggestion first, then every candidate, and keeps a gone one", async () => {
  const fake = await connected()
  const { candidates } = fake.core.snapshot('ses_main')
  const options = rowOptions(null, candidates, pnyx('anthropic/claude-haiku-4.5'))
  expect(options.slice(0, 2)).toEqual([
    { title: 'no trace', value: null },
    { title: 'anthropic/claude-haiku-4.5 (suggested)', value: 'external_claude-haiku-4.5' },
  ])
  const offered = options.map(option => option.value)
  expect(offered.filter(value => value === 'external_claude-haiku-4.5')).toHaveLength(1)
  expect(offered).toHaveLength(candidates.length + 1)

  const gone = { model_name: 'old/model', supplier_string: 'external_old', max_model_len: 1 }
  expect(rowOptions(gone, candidates, null)[1]).toEqual({ title: 'old/model (gone)', value: 'external_old' })
})

test('the setup says where each model gets its PNYX model, and the draft wins over a name or a guess', () => {
  const grok = pnyx('x-ai/grok-4.5')
  const flash = pnyx('google/gemini-3-flash-preview')
  const local = (source: 'option' | 'chosen' | 'name' | 'suggested' | null, pnyxModel = flash) => ({
    key: 'google/gemini-3.6-flash',
    providerID: 'google',
    label: 'Gemini 3.6 Flash',
    pnyx: source ? pnyxModel : null,
    source,
  })
  expect(mappingOf(local('option', grok), { 'google/gemini-3.6-flash': null })).toEqual({
    model: grok,
    note: ' · set in the plugin options',
  })
  expect(mappingOf(local('name'), {})).toEqual({ model: flash, note: ' · same name' })
  expect(mappingOf(local('name'), { 'google/gemini-3.6-flash': grok })).toEqual({ model: grok, note: '' })
  expect(mappingOf(local('suggested'), {})).toEqual({
    model: null,
    note: ' · suggested: google/gemini-3-flash-preview',
  })
  expect(mappingOf(local('suggested'), { 'google/gemini-3.6-flash': flash })).toEqual({ model: flash, note: '' })
  expect(mappingOf(local(null), {})).toEqual({ model: null, note: '' })
})

test('the first-start question tells the models by name from the suggested ones', async () => {
  const flash = { providerID: 'google', id: 'gemini-3.6-flash', name: 'Gemini 3.6 Flash', prices: {} }
  const fake = fakeOpenCode({ locals: [...LOCALS, flash] })
  await fake.core.start()
  expect(proposalText(fake.core.snapshot('ses_main').locals)).toBe(
    '1 by name, 1 suggested · Qwen 3.8 Flash → qwen/qwen3.8-flash · Gemini 3.6 Flash → google/gemini-3-flash-preview (suggested)',
  )
})
