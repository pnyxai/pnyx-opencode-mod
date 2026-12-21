/**
 * PNYX as a provider of OpenCode: the models PNYX routes for the token are offered as
 * `pnyx/<model>`, and a request to one of them is PNYX's to route, never the mod's to recommend.
 */
import { describe, expect, test } from 'bun:test'

import { toMapped } from '../src/map'
import type { MappedModel } from '../src/types'
import { MODELS } from './fixtures'
import { fakeOpenCode, LOCALS, resolveOn } from './harness'
import type { Fake, World } from './harness'

const ROUTER = { providerID: 'pnyx', id: 'PNYX/router' }
const HAIKU = toMapped(MODELS.find(one => one.model_name === 'anthropic/claude-haiku-4.5') as MappedModel)
const MAPPED: World = { stored: { map: { 'anthropic/claude-haiku-5-5': HAIKU } } }

async function started(world: World = MAPPED): Promise<Fake> {
  const fake = fakeOpenCode(world)
  await fake.core.start()
  return fake
}

/** PNYX's answer to a routed request, as its headers come. */
const ROUTED = {
  'pnyx-trace-router': 'trace-routed',
  'pnyx-trace-supplier': 'external_gpt-x',
  'pnyx-cost-usd': '0.0021',
  'pnyx-budget-total-usd': '24.80',
}

describe('the models PNYX routes', () => {
  test('are read with the token and offered to OpenCode', async () => {
    const fake = await started()
    const read = fake.received.find(one => one.path === '/relay/text-generation/v1/models')
    expect(read?.method).toBe('GET')
    expect(read?.headers['authorization']).toBe('Bearer fake-token-for-tests-123')
    expect(fake.offered.at(-1)).toEqual([
      { id: 'PNYX/router', maxModelLen: null },
      { id: 'PNYX/pocket_network', maxModelLen: 131072 },
    ])
  })

  test('are none without a token', async () => {
    const fake = await started({ ...MAPPED, token: '' })
    expect(fake.offered.at(-1)).toEqual([])
    expect(fake.received.some(one => one.path.endsWith('/v1/models'))).toBe(false)
  })

  test('stay as they were when PNYX does not answer them', async () => {
    const fake = await started()
    fake.routes.routerModels = { status: 500 }
    await fake.core.start()
    expect(fake.offered.at(-1)?.map(one => one.id)).toEqual(['PNYX/router', 'PNYX/pocket_network'])
    expect(fake.logs.some(line => line.includes('PNYX/router models') && line.includes('HTTP 500'))).toBe(true)
  })

  test('are taken back when PNYX refuses the token', async () => {
    const fake = await started()
    fake.routes.models = { status: 401, body: { message: 'token expired' } }
    await fake.core.start()
    expect(fake.offered.at(-1)).toEqual([])
  })

  test('are not local models to map', async () => {
    const fake = await started({ ...MAPPED, locals: [...LOCALS, { ...ROUTER, name: 'PNYX/router', prices: {} }] })
    expect(fake.core.snapshot('ses_main').locals.map(one => one.providerID)).not.toContain('pnyx')
  })
})

describe('a request to a PNYX model', () => {
  test('is not relayed for a recommendation and keeps its model', async () => {
    const fake = await started()
    expect(await resolveOn(fake, { providerID: 'pnyx', model: 'PNYX/router' })).toEqual(ROUTER)
    expect(fake.relays()).toEqual([])
    expect(fake.last()).toBeUndefined()
  })

  test('is not sent to PNYX a second time in remote mode', async () => {
    const fake = await started({ ...MAPPED, remote: true })
    const outgoing = {
      sessionID: 'ses_main',
      kind: 'primary',
      model: ROUTER,
      url: 'https://gateway.pnyxai.com/relay/text-generation/v1/chat/completions',
      body: JSON.stringify({ model: 'PNYX/router', messages: [] }),
    }
    expect(await fake.core.request(outgoing)).toBeNull()
    expect(fake.relays()).toEqual([])
  })

  test("shows what PNYX ran and adds PNYX's charge, with no usage update", async () => {
    const fake = await started()
    fake.core.step('ses_main', true)
    await fake.core.resolve({ sessionID: 'ses_main', kind: 'primary', model: ROUTER })
    fake.core.stepStarted('ses_main', 'msg_1', ROUTER, fake.clock.now())
    await fake.core.routed({ sessionID: 'ses_main', kind: 'primary', model: ROUTER, status: 200, headers: ROUTED })
    await fake.core.stepEnded(
      'msg_1',
      { input: 10, output: 5, cache: { read: 0, write: 0 } },
      fake.clock.now(),
      true,
      0,
    )
    expect(fake.last()).toBe('PNYX ran gpt-x · $0.0021')
    expect(fake.core.snapshot('ses_main').spent).toBe('<$0.01 · PNYX/router ×1')
    expect(fake.usages()).toEqual([])
    expect(await fake.core.command('ses_main', '')).toContain(
      "Spent: <$0.01 · PNYX/router ×1 (OpenCode's cost, PNYX's models at PNYX's charge)",
    )
    expect(fake.core.snapshot('ses_main').line.balance).toBe('24.8000')
  })

  test("OpenCode's own request, as a title, adds its charge and leaves the band", async () => {
    const fake = await started()
    await fake.core.routed({ sessionID: 'ses_main', kind: 'title', model: ROUTER, status: 200, headers: ROUTED })
    expect(fake.last()).toBeUndefined()
    expect(fake.core.snapshot('ses_main').spent).toBe('<$0.01 · PNYX/router ×1')
  })

  for (const [status, check] of [
    [401, 'invalid-token'],
    [402, 'no-balance'],
    [429, 'ok'],
  ] as const) {
    test(`refused with ${status} says so, adds no spend and the check is ${check}`, async () => {
      const fake = await started()
      await fake.core.routed({ sessionID: 'ses_main', kind: 'primary', model: ROUTER, status, headers: {} })
      expect(fake.last()).toBe(`PNYX refused it (HTTP ${status})`)
      expect(fake.core.snapshot('ses_main').spent).toBeNull()
      expect(fake.core.inspect('ses_main').shared.check.kind).toBe(check)
    })
  }

  test("a subagent's shows what ran and is not added to the session's spend", async () => {
    const fake = await started({ ...MAPPED, sessions: { ses_sub: { parentID: 'ses_main' } } })
    await fake.core.routed({ sessionID: 'ses_sub', kind: 'primary', model: ROUTER, status: 200, headers: ROUTED })
    expect(fake.last('ses_sub')).toBe('PNYX ran gpt-x · $0.0021')
    expect(fake.core.snapshot('ses_sub').spent).toBeNull()
  })
})
