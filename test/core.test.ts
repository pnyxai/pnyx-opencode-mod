import { describe, expect, test } from 'bun:test'

import { ASK_MS, formatCost, HEALTH_EVERY_MS, RETRY_MS, SEEN_MS, WAIT_MS } from '../src/core'
import { toMapped } from '../src/map'
import type { LocalModel } from '../src/map'
import type { MappedModel } from '../src/types'
import { MODELS } from './fixtures'
import { recommends } from './gateway-stub'
import { fakeOpenCode, flush, resolveOn, TOKEN } from './harness'
import type { Fake, World } from './harness'

const pnyx = (name: string): MappedModel => toMapped(MODELS.find(one => one.model_name === name) as MappedModel)
const anthropic = (id: string, name: string): LocalModel => ({ providerID: 'anthropic', id, name, prices: {} })
const google = (id: string, name: string, input: number, output: number): LocalModel => ({
  providerID: 'google',
  id,
  name,
  prices: { input, output, cache: input / 10 },
})
/** The user's Anthropic models in OpenCode, with the names OpenCode gives them. */
const LOCALS = [
  anthropic('claude-haiku-5-5', 'Haiku'),
  anthropic('claude-sonnet-5-5', 'Sonnet'),
  anthropic('claude-opus-5-5', 'Opus'),
  anthropic('claude-fable-5-2', 'Fable'),
]
/** The map the user saved for them. */
const MAP = {
  'anthropic/claude-haiku-5-5': pnyx('anthropic/claude-haiku-4.5'),
  'anthropic/claude-sonnet-5-5': pnyx('anthropic/claude-sonnet-4.6'),
  'anthropic/claude-opus-5-5': pnyx('x-ai/grok-4.5'),
  'anthropic/claude-fable-5-2': pnyx('deepseek/deepseek-v4.1-flash'),
}
/** What PNYX calls each of them in a recommendation. */
const TAG = { haiku: 'claude-haiku-4.5', sonnet: 'claude-sonnet-4.6', opus: 'grok-4.5', fable: 'deepseek-v4.1-flash' }
const READY: World = { stored: { map: MAP }, locals: LOCALS }
const GEMINI = [
  google('gemini-3.1-pro-preview', 'Gemini 3.1 Pro', 2, 12),
  google('gemini-3-flash-preview', 'Gemini 3 Flash', 0.5, 3),
]

async function started(world: World = READY): Promise<Fake> {
  const fake = fakeOpenCode(world)
  await fake.core.start()
  return fake
}

const withMode = (behavior: string, world: World = READY): World => ({
  ...world,
  stored: { ...world.stored, behavior },
})

describe('the start check', () => {
  test('with no token, PNYX is never called and the band asks for one', async () => {
    const fake = await started({ ...READY, token: '' })
    expect(fake.received).toEqual([])
    expect(fake.core.snapshot('ses_main').line).toEqual({
      facts: ['API key required'],
      color: 'red',
      command: 'opencode auth login pnyx',
    })
    expect(await resolveOn(fake)).toEqual({ providerID: 'anthropic', id: 'claude-opus-5-5' })
    expect(fake.received).toEqual([])
  })

  test('a token set later with opencode auth login counts from the next prompt, with no restart', async () => {
    const world: World = { ...READY, token: '' }
    const fake = await started(world)
    world.token = TOKEN
    // The first prompt sets off the check and goes on unasked; the next one goes to PNYX.
    await resolveOn(fake)
    expect(fake.relays()).toHaveLength(0)
    expect(fake.core.snapshot('ses_main').line.facts).toEqual(['Connected'])
    await resolveOn(fake)
    expect(fake.relays()).toHaveLength(1)
    expect(fake.relays()[0]!.headers['authorization']).toBe(`Bearer ${TOKEN}`)
  })

  test('a token changed with opencode auth login replaces the old one once PNYX takes it', async () => {
    const world: World = { ...READY }
    const fake = await started(world)
    world.token = 'fake-token-after-login-456'
    await resolveOn(fake)
    await resolveOn(fake)
    expect(fake.relays().map(one => one.headers['authorization'])).toEqual(['Bearer fake-token-after-login-456'])
  })

  test('a token refused with 401, then replaced, goes on in the stopped session', async () => {
    const world: World = { ...READY }
    const fake = await started(world)
    fake.routes.relay = { status: 401, body: { message: 'token expired' } }
    await resolveOn(fake)
    expect(fake.core.snapshot('ses_main').line.facts).toEqual(['Stopped for this session (token expired)'])
    world.token = 'fake-token-after-login-456'
    fake.routes.relay = recommends(TAG.opus)
    await resolveOn(fake)
    await resolveOn(fake)
    expect(fake.relays()).toHaveLength(2)
    expect(fake.core.snapshot('ses_main').line.facts).not.toContain('Stopped for this session (token expired)')
  })

  test('a token removed with opencode auth logout stops the calls at the next prompt', async () => {
    const world: World = { ...READY }
    const fake = await started(world)
    world.token = ''
    // The start check's storage reads take a moment: the prompt must not relay meanwhile.
    const get = fake.host.storage.get
    let release = () => {}
    const held = new Promise<void>(resolve => (release = resolve))
    fake.host.storage.get = async key => (key === 'map' ? held.then(() => get(key)) : get(key))
    const before = fake.received.length
    expect(await resolveOn(fake)).toEqual({ providerID: 'anthropic', id: 'claude-opus-5-5' })
    expect(fake.received.slice(before)).toEqual([])
    expect(fake.core.snapshot('ses_main').line.facts).toEqual(['API key required'])
    release()
  })

  test('a token that appears later also starts the health check', async () => {
    const world: World = { ...READY, token: '' }
    const fake = await started(world)
    await fake.clock.advance(HEALTH_EVERY_MS)
    expect(fake.received).toEqual([])
    world.token = TOKEN
    await resolveOn(fake)
    const before = fake.received.length
    await fake.clock.advance(HEALTH_EVERY_MS)
    expect(fake.received.slice(before).map(one => one.path)).toEqual(['/healthz'])
  })

  test('prompts at once with a new token check it with PNYX once', async () => {
    const world: World = { ...READY, token: '' }
    const fake = await started(world)
    world.token = TOKEN
    await Promise.all([resolveOn(fake), resolveOn(fake, { sessionID: 'ses_two' })])
    expect(fake.received.filter(one => one.path.startsWith('/insights/models'))).toHaveLength(1)
  })

  test('a prompt during the start check starts no other', async () => {
    const fake = fakeOpenCode(READY)
    await Promise.all([resolveOn(fake), fake.core.start()])
    expect(fake.received.filter(one => one.path.startsWith('/insights/models'))).toHaveLength(1)
    const before = fake.received.length
    await fake.clock.advance(HEALTH_EVERY_MS)
    expect(fake.received.slice(before).map(one => one.path)).toEqual(['/healthz'])
  })

  test('a prompt never waits for the start check, even with a new token', async () => {
    const world: World = { ...READY, token: '' }
    const fake = await started(world)
    world.token = TOKEN
    fake.routes.models = { ...fake.routes.models!, delayMs: 60_000 } as never
    const resolving = resolveOn(fake, { waitMs: 0 })
    const waiting = new Promise(resolve => setTimeout(() => resolve('waiting'), 200))
    expect(await Promise.race([resolving, waiting])).toEqual({
      providerID: 'anthropic',
      id: 'claude-opus-5-5',
    })
  })

  test('the band reads a new token at once and never waits for its check', async () => {
    const world: World = { ...READY, token: '' }
    const fake = await started(world)
    world.token = TOKEN
    fake.routes.models = { ...fake.routes.models!, delayMs: 60_000 } as never
    const waiting = new Promise(resolve => setTimeout(() => resolve('waiting'), 200))
    expect(await Promise.race([fake.core.refreshLocals().then(() => 'read'), waiting])).toBe('read')
    expect(fake.core.snapshot('ses_main')).toMatchObject({ keyState: 'Set', line: { facts: ['Checking…'] } })
  })

  test('a start that failed is tried again at the next prompt', async () => {
    const world: World = { ...READY, token: '' }
    const fake = await started(world)
    world.token = TOKEN
    const get = fake.host.storage.get
    fake.host.storage.get = async key => {
      if (key === 'map') throw new Error('storage failed')
      return get(key)
    }
    expect(await resolveOn(fake)).toEqual({ providerID: 'anthropic', id: 'claude-opus-5-5' })
    fake.host.storage.get = get
    await resolveOn(fake)
    await resolveOn(fake)
    expect(fake.core.snapshot('ses_main').line.facts).toEqual(['Connected'])
    expect(fake.relays().length).toBeGreaterThan(0)
  })

  test('a new token lets go only the sessions a refused token stopped', async () => {
    const world: World = { ...READY }
    const fake = await started(world)
    fake.routes.relay = { status: 402, body: { message: 'no balance' } }
    await resolveOn(fake, { sessionID: 'ses_poor' })
    world.token = 'fake-token-after-login-456'
    fake.routes.relay = recommends(TAG.opus)
    await resolveOn(fake)
    await resolveOn(fake)
    expect(fake.core.snapshot('ses_poor').line.facts).toEqual(['Stopped for this session (no balance)'])
  })

  test('when the token cannot be read, the last one stays', async () => {
    const world: World = { ...READY }
    const fake = await started(world)
    world.token = null
    await resolveOn(fake)
    expect(fake.relays().at(-1)!.headers['authorization']).toBe(`Bearer ${TOKEN}`)
    expect(fake.logs.some(line => line.startsWith('The PNYX token could not be read, the last one stays'))).toBe(true)
  })

  test('with a token and a map, the band says Connected, the mode and the balance', async () => {
    const fake = await started()
    expect(fake.core.snapshot('ses_main').line).toEqual({
      facts: ['Connected'],
      behavior: 'ask',
      balance: '24.9600',
      color: 'green',
    })
    expect(fake.received[0]!.headers['user-agent']).toBe('pnyx-opencode-mod/9.9.9 opencode/2.6.4')
  })

  test('with no map, PNYX proposes one from your models, and nothing is relayed until it is saved', async () => {
    const fake = await started({ locals: [...LOCALS, google('gemini-3.6-flash', 'Gemini 3.6 Flash', 0.3, 2.5)] })
    const snapshot = fake.core.snapshot('ses_main')
    // Gemini 3.6 Flash has a PNYX model of its line and generation; PNYX lists no Claude 5.
    expect(snapshot.proposal).toEqual({ 'google/gemini-3.6-flash': pnyx('google/gemini-3-flash-preview') })
    expect(snapshot.line.facts).toEqual(['Connected', 'No model map, see /pnyx setup'])
    await resolveOn(fake)
    expect(fake.relays()).toEqual([])

    expect(await fake.core.saveMap(MAP)).toBeNull()
    expect(fake.stored.map).toEqual(MAP)
    expect(fake.core.snapshot('ses_main').proposal).toBeNull()
    await resolveOn(fake)
    expect(fake.relays()).toHaveLength(1)
  })

  test("a map of the old four Claude rows is no map: PNYX proposes one of the user's models", async () => {
    const old = { haiku: MAP['anthropic/claude-haiku-5-5'], sonnet: null, opus: null, fable: null }
    const fake = await started({ locals: [...LOCALS, ...GEMINI], stored: { map: old } })
    expect(fake.core.snapshot('ses_main').proposal).not.toBeNull()
    await resolveOn(fake)
    expect(fake.relays()).toEqual([])
  })

  test('models OpenCode lists only after the plugin loads are in the map on offer', async () => {
    const world: World = { locals: [] }
    const fake = await started(world)
    expect(fake.core.snapshot('ses_main').proposal).toBeNull()
    world.locals = [...LOCALS, google('gemini-3.6-flash', 'Gemini 3.6 Flash', 0.3, 2.5)]
    await fake.core.refreshLocals()
    expect(fake.core.snapshot('ses_main').proposal).toEqual({
      'google/gemini-3.6-flash': pnyx('google/gemini-3-flash-preview'),
    })
    fake.core.notNow()
    await fake.core.refreshLocals()
    expect(fake.core.snapshot('ses_main').proposal).toBeNull()
  })

  test('a session kept off is not offered the first map', async () => {
    const fake = await started({ stored: { projectsOff: ['/home/me/my-app'] } })
    await fake.core.sessionCreated('ses_main', null)
    expect(fake.core.snapshot('ses_main').proposal).toBeNull()
  })

  test('"Not now" saves nothing, and the next session offers the map again', async () => {
    const fake = await started({})
    fake.core.notNow()
    expect(fake.core.snapshot('ses_main').proposal).toBeNull()
    expect(fake.stored.map).toBeUndefined()
    await fake.core.sessionCreated('ses_two', null)
    expect(fake.core.snapshot('ses_two').proposal).not.toBeNull()
  })

  test('one PNYX model may stand for several of your models', async () => {
    const fake = await started({})
    const fable = MAP['anthropic/claude-fable-5-2']
    expect(await fake.core.saveMap({ ...MAP, 'anthropic/claude-opus-5-5': fable })).toBeNull()
    expect(fake.core.snapshot('ses_main').changes).toEqual([])
  })

  for (const [status, body, line] of [
    [401, { message: 'token expired' }, ['Token expired', 'No traces will be recorded']],
    [402, { message: 'insufficient budget' }, ['No balance (insufficient budget)', 'No traces will be recorded']],
    [403, {}, ['This routing profile cannot read insights', 'No traces will be recorded']],
  ] as const) {
    test(`a start check answered ${status} shows PNYX's reason and relays nothing`, async () => {
      const fake = await started({ ...READY, routes: { models: { status, body } } })
      expect(fake.core.snapshot('ses_main').line.facts).toEqual([...line])
      expect(fake.core.snapshot('ses_main').line.portal).toBe(true)
      await resolveOn(fake)
      expect(fake.relays()).toEqual([])
    })
  }

  test('an unreachable PNYX at start still relays with the saved map', async () => {
    const fake = await started({ ...READY, routes: { models: { status: 503 } } })
    expect(fake.core.snapshot('ses_main').line.facts).toEqual(['Unreachable (HTTP 503)'])
    await resolveOn(fake)
    expect(fake.relays()).toHaveLength(1)
  })

  test('while PNYX cannot list its models, only the models saved in the map are declared', async () => {
    const map = { 'google/gemini-3.6-flash': pnyx('google/gemini-3-flash-preview') }
    const world = { stored: { map }, locals: [...GEMINI, google('gemini-3.6-flash', 'Gemini 3.6 Flash', 0.3, 2.5)] }
    const pro = { providerID: 'google', model: 'gemini-3.1-pro-preview' }
    const fake = await started({ ...world, routes: { models: { status: 503 } } })
    await resolveOn(fake, pro)
    expect(fake.relays()[0]!.headers['pnyx-supplier-allow']).toBe('gemini-3-flash-preview')
    // With the catalogue, the other Gemini models follow their names.
    const listed = await started(world)
    await resolveOn(listed, pro)
    expect(listed.relays()[0]!.headers['pnyx-supplier-allow']).toBe('gemini-3.1-pro-preview,gemini-3-flash-preview')
  })

  test('a mapped model gone from PNYX is a change to answer, and "Keep as is" silences it', async () => {
    const gone = {
      ...MAP,
      'anthropic/claude-fable-5-2': { model_name: 'old/model', supplier_string: 'external_old', max_model_len: 1000 },
    }
    const fake = await started({ ...READY, stored: { map: gone } })
    expect(fake.core.snapshot('ses_main').changes).toEqual(['old/model is gone from PNYX'])
    await fake.core.keepChanges()
    expect(fake.core.snapshot('ses_main').changes).toEqual([])
    await fake.core.sessionCreated('ses_two', null)
    expect(fake.core.snapshot('ses_two').changes).toEqual([])
  })

  test('only /healthz goes out every minute, with no token', async () => {
    const fake = await started()
    const before = fake.received.length
    await fake.clock.advance(HEALTH_EVERY_MS * 3)
    const after = fake.received.slice(before)
    expect(after.map(one => one.path)).toEqual(['/healthz', '/healthz', '/healthz'])
    expect(after.every(one => one.headers['authorization'] === undefined)).toBe(true)
  })

  test('a failing /healthz shows Unreachable, and the next 200 clears it', async () => {
    const fake = await started()
    fake.routes.healthz = { status: 500 }
    await fake.clock.advance(HEALTH_EVERY_MS)
    expect(fake.core.snapshot('ses_main').line.facts).toEqual(['Unreachable (HTTP 500)'])
    fake.routes.healthz = { status: 200 }
    await fake.clock.advance(HEALTH_EVERY_MS)
    expect(fake.core.snapshot('ses_main').line.facts).toEqual(['Connected'])
  })
})

describe('one relay per model request', () => {
  test("titles, compactions and generate are OpenCode's own requests and are not relayed", async () => {
    const fake = await started()
    for (const kind of ['title', 'compaction', 'generate']) {
      await fake.core.resolve({
        sessionID: 'ses_main',
        kind,
        model: { providerID: 'anthropic', id: 'claude-opus-5-5' },
      })
    }
    expect(fake.relays()).toEqual([])
  })

  test('the relay declares the mapped models and names the session', async () => {
    const fake = await started()
    await resolveOn(fake)
    const [sent] = fake.relays()
    expect(sent!.headers['authorization']).toBe(`Bearer ${TOKEN}`)
    expect(sent!.headers['x-claude-code-session-id']).toBe('ses_main')
    // In the order a switch would choose, so PNYX gets the prices of the model it would run.
    expect(sent!.headers['pnyx-supplier-allow']).toBe([TAG.opus, TAG.haiku, TAG.fable, TAG.sonnet].join(','))
    expect(JSON.parse(sent!.body).messages).toEqual([{ role: 'user', content: 'What colour is a ripe banana?' }])
  })

  test('a declared model gone from PNYX is left out of the header', async () => {
    const gone = {
      ...MAP,
      'anthropic/claude-fable-5-2': { model_name: 'old/model', supplier_string: 'external_old', max_model_len: 1000 },
    }
    const fake = await started({ ...READY, stored: { map: gone } })
    await resolveOn(fake)
    expect(fake.relays()[0]!.headers['pnyx-supplier-allow']).toBe([TAG.opus, TAG.haiku, TAG.sonnet].join(','))
  })

  test("a prompt's later steps keep its decision, do not wait, and are relayed in the background", async () => {
    const fake = await started(withMode('switch'))
    fake.routes.relay = recommends(TAG.haiku)
    expect((await resolveOn(fake)).id).toBe('claude-haiku-5-5')

    fake.routes.relay = { ...recommends(TAG.fable), delayMs: 60_000 }
    let settled = false
    const later = fake.core.resolve({
      sessionID: 'ses_main',
      kind: 'primary',
      model: { providerID: 'anthropic', id: 'claude-haiku-5-5' },
    })
    void later.then(() => (settled = true))
    fake.core.step('ses_main', false)
    await flush()
    expect(settled).toBe(true)
    expect((await later).id).toBe('claude-haiku-5-5')
    expect(fake.relays()).toHaveLength(2)
  })

  test('a subagent is traced under its root session, never waits and never decides', async () => {
    const fake = await started({ ...withMode('switch'), sessions: { ses_child: { parentID: 'ses_main' } } })
    fake.routes.relay = { ...recommends(TAG.haiku), delayMs: 60_000 }
    let settled = false
    const resolved = fake.core.resolve({
      sessionID: 'ses_child',
      kind: 'primary',
      model: { providerID: 'anthropic', id: 'claude-opus-5-5' },
    })
    void resolved.then(() => (settled = true))
    fake.core.step('ses_child', true)
    await flush()
    expect(settled).toBe(true)
    expect((await resolved).id).toBe('claude-opus-5-5')
    expect(fake.relays()[0]!.headers['x-claude-code-session-id']).toBe('ses_main')
  })

  test('the first request waits at most 6 s, then goes on unchanged and is counted as late', async () => {
    const fake = await started(withMode('switch'))
    fake.routes.relay = { ...recommends(TAG.haiku), delayMs: WAIT_MS + 1000 }
    const model = await resolveOn(fake, { waitMs: WAIT_MS })
    expect(model.id).toBe('claude-opus-5-5')
    expect(fake.last()).toBe('No answer within 6 s · request unchanged')
    await fake.clock.advance(2000)
    expect(fake.last()).toBe(`Recommended ${TAG.haiku} too late · request unchanged`)
    expect(fake.core.inspect('ses_main').session.relays).toMatchObject({ late: 1, failed: 0 })
  })

  test('a body over 4 MiB is not sent and is counted as failed', async () => {
    const fake = await started({
      ...READY,
      sessions: { ses_main: { messages: [{ type: 'user', text: 'x'.repeat(5 << 20) }] } },
    })
    await resolveOn(fake)
    expect(fake.relays()).toEqual([])
    expect(fake.last()).toBe('Skipped: the conversation is over 4 MB')
    expect(fake.core.inspect('ses_main').session.relays.failed).toBe(1)
  })
})

describe('what each mode does with a recommendation', () => {
  test('the model in use is confirmed in every mode', async () => {
    for (const mode of ['observe', 'ask', 'switch']) {
      const fake = await started(withMode(mode))
      fake.routes.relay = recommends(TAG.opus)
      expect((await resolveOn(fake)).id).toBe('claude-opus-5-5')
      expect(fake.last()).toBe('Confirms Opus')
      expect(fake.asks()).toEqual([])
    }
  })

  test('observe only shows another model', async () => {
    const fake = await started(withMode('observe'))
    fake.routes.relay = recommends(TAG.haiku)
    expect((await resolveOn(fake)).id).toBe('claude-opus-5-5')
    expect(fake.last()).toBe('Recommends Haiku')
  })

  test("a request's time is measured on a clock the system time cannot move back", async () => {
    const fake = await started(withMode('switch'))
    fake.routes.relay = { ...recommends(TAG.haiku), delayMs: 700 }
    fake.core.step('ses_main', true)
    const resolved = fake.core.resolve({
      sessionID: 'ses_main',
      kind: 'primary',
      model: { providerID: 'anthropic', id: 'claude-opus-5-5' },
    })
    await fake.clock.advance(300)
    fake.clock.setWall(-5_000)
    await fake.clock.advance(SEEN_MS)
    await resolved
    expect(fake.notices()).toEqual(['⇄ Switched Opus → Haiku · 0.7 s'])
  })

  test('switch moves the request inside its provider, with a notice', async () => {
    const fake = await started(withMode('switch'))
    fake.routes.relay = recommends(TAG.haiku)
    expect(await resolveOn(fake)).toEqual({ providerID: 'anthropic', id: 'claude-haiku-5-5' })
    expect(fake.last()).toBe('Switched Opus → Haiku')
    expect(fake.notices()).toEqual(['⇄ Switched Opus → Haiku · 0.0 s'])
  })

  test("switch moves a Gemini request to the Gemini model PNYX recommends, declared at OpenCode's prices", async () => {
    const fake = await started({ ...withMode('switch'), stored: { map: {}, behavior: 'switch' }, locals: GEMINI })
    fake.routes.relay = recommends('gemini-3-flash-preview')
    const model = await resolveOn(fake, { providerID: 'google', model: 'gemini-3.1-pro-preview' })
    expect(model).toEqual({ providerID: 'google', id: 'gemini-3-flash-preview' })
    expect(fake.last()).toBe('Switched Gemini 3.1 Pro → Gemini 3 Flash')
    expect(fake.relays()[0]!.headers['pnyx-local-suppliers']).toBe(
      'gemini-3.1-pro-preview;1048576;2;12;0.2,gemini-3-flash-preview;1048576;0.5;3;0.05',
    )
  })

  test("a switched request the provider fails goes back to the user's model at once, for the rest of the prompt", async () => {
    const fake = await started(withMode('switch'))
    fake.routes.relay = recommends(TAG.haiku)
    expect((await resolveOn(fake)).id).toBe('claude-haiku-5-5')

    const failed = { providerID: 'anthropic', id: 'claude-haiku-5-5' }
    const wait = { retry: true, delay: 30_000 } as const
    const error = { type: 'provider.rate-limit', message: 'Rate limit exceeded', retryAfterMs: 30_000 }
    // Haiku's limit is not Opus's: the retry need not wait.
    expect(fake.core.retry('ses_main', failed, error, wait)).toEqual({ retry: true, delay: 0 })
    expect(fake.last()).toBe('Haiku failed (rate limit) · back to Opus')
    // OpenCode retries with the model the mod gave it; the retry and the prompt's later requests go back.
    expect((await resolveOn(fake, { first: false, model: 'claude-haiku-5-5' })).id).toBe('claude-opus-5-5')
    expect((await resolveOn(fake, { first: false })).id).toBe('claude-opus-5-5')
    // The user's model failing too is OpenCode's to retry, as it decided.
    expect(fake.core.retry('ses_main', { providerID: 'anthropic', id: 'claude-opus-5-5' }, error, wait)).toEqual(wait)
    // Until its limit is over, Haiku is not declared, so PNYX picks among the others.
    await resolveOn(fake)
    expect(fake.relays().at(-1)!.headers['pnyx-supplier-allow']).toBe([TAG.opus, TAG.fable, TAG.sonnet].join(','))
    await fake.clock.advance(30_000)
    expect((await resolveOn(fake)).id).toBe('claude-haiku-5-5')
    expect(fake.relays().at(-1)!.headers['pnyx-supplier-allow']).toContain(TAG.haiku)
  })

  test("a failing request on the user's own model is left to OpenCode, with a notice when the wait is long", async () => {
    const fake = await started(withMode('switch'))
    fake.routes.relay = recommends(TAG.opus)
    await resolveOn(fake)
    const opus = { providerID: 'anthropic', id: 'claude-opus-5-5' }
    const error = { type: 'provider.rate-limit' }
    expect(fake.core.retry('ses_main', opus, error, { retry: true, delay: 5_000 })).toEqual({
      retry: true,
      delay: 5_000,
    })
    expect(fake.last()).toBe('Confirms Opus')
    const hours = { retry: true, delay: 33_318_000 } as const
    expect(fake.core.retry('ses_main', opus, error, hours)).toEqual(hours)
    expect(fake.last()).toBe('Opus failed (rate limit) · OpenCode retries in 9 h')
    expect(fake.core.retry('ses_main', opus, error, { retry: true, delay: 90_000 })).toBeTruthy()
    expect(fake.last()).toBe('Opus failed (rate limit) · OpenCode retries in 2 min')
    expect((await resolveOn(fake, { first: false })).id).toBe('claude-opus-5-5')
  })

  test('of several models that stand for the recommended one, the one in use is confirmed, else its namesake runs', async () => {
    const flash = google('gemini-3.6-flash', 'Gemini 3.6 Flash', 0.3, 2.5)
    const map = { 'google/gemini-3.6-flash': pnyx('google/gemini-3-flash-preview') }
    const fake = await started({ stored: { map, behavior: 'switch' }, locals: [...GEMINI, flash] })
    fake.routes.relay = recommends('gemini-3-flash-preview')
    expect((await resolveOn(fake, { providerID: 'google', model: 'gemini-3.6-flash' })).id).toBe('gemini-3.6-flash')
    expect(fake.last()).toBe('Confirms Gemini 3.6 Flash')
    expect(fake.relays()[0]!.headers['pnyx-local-suppliers']).toStartWith('gemini-3-flash-preview;1048576;0.3;2.5;')
    const model = await resolveOn(fake, { providerID: 'google', model: 'gemini-3.1-pro-preview', sessionID: 'ses_two' })
    expect(model.id).toBe('gemini-3-flash-preview')
  })

  test('a PNYX model several stand for is declared at the prices of the one a switch would run', async () => {
    const flash = google('gemini-3.6-flash', 'Gemini 3.6 Flash', 0.3, 2.5)
    const map = { 'google/gemini-3.6-flash': pnyx('google/gemini-3-flash-preview') }
    const fake = await started({ stored: { map, behavior: 'switch' }, locals: [GEMINI[0]!, flash, GEMINI[1]!] })
    fake.routes.relay = recommends('gemini-3-flash-preview')
    expect((await resolveOn(fake, { providerID: 'google', model: 'gemini-3.1-pro-preview' })).id).toBe(
      'gemini-3-flash-preview',
    )
    expect(fake.relays()[0]!.headers['pnyx-local-suppliers']).toBe(
      'gemini-3.1-pro-preview;1048576;2;12;0.2,gemini-3-flash-preview;1048576;0.5;3;0.05',
    )
  })

  test("only the request's provider's models are declared: OpenCode moves a request only inside its provider", async () => {
    const fake = await started({ ...withMode('switch'), locals: [...LOCALS, ...GEMINI] })
    await resolveOn(fake)
    expect(fake.relays()[0]!.headers['pnyx-supplier-allow']).toBe(
      [TAG.opus, TAG.haiku, TAG.fable, TAG.sonnet].join(','),
    )
    await resolveOn(fake, { providerID: 'google', model: 'gemini-3.1-pro-preview', sessionID: 'ses_two' })
    expect(fake.relays()[1]!.headers['pnyx-supplier-allow']).toBe('gemini-3.1-pro-preview,gemini-3-flash-preview')
  })

  test('a request whose provider has no PNYX model is not relayed, and the band says why', async () => {
    const fake = await started(withMode('switch'))
    const model = await resolveOn(fake, { providerID: 'opencode', model: 'deepseek-v4.1-flash-free' })
    expect(model.id).toBe('deepseek-v4.1-flash-free')
    expect(fake.relays()).toEqual([])
    expect(fake.last()).toBe('None of your opencode models stands for a PNYX model · see /pnyx setup')
  })

  test('a failing model list keeps the last one read, and the request goes on', async () => {
    const world: World = { ...withMode('switch') }
    const fake = await started(world)
    world.locals = null
    fake.routes.relay = recommends(TAG.haiku)
    expect((await resolveOn(fake)).id).toBe('claude-haiku-5-5')
    expect(() => fake.core.snapshot('ses_main')).not.toThrow()
    expect(fake.logs).toContain("OpenCode's model list failed, the last one stays: provider catalog failed")
  })

  test('the model in use is named as OpenCode names it, even with no PNYX model of its own', async () => {
    const { 'anthropic/claude-opus-5-5': _opus, ...noOpus } = MAP
    const fake = await started({ ...READY, stored: { map: noOpus, behavior: 'switch' } })
    fake.routes.relay = recommends(TAG.haiku)
    expect((await resolveOn(fake)).id).toBe('claude-haiku-5-5')
    expect(fake.last()).toBe('Switched Opus → Haiku')
  })

  test('a model OpenCode no longer offers is not declared', async () => {
    const fake = await started({ ...withMode('switch'), locals: LOCALS.filter(one => one.name !== 'Haiku') })
    fake.routes.relay = recommends(TAG.haiku)
    expect((await resolveOn(fake)).id).toBe('claude-opus-5-5')
    expect(fake.relays()[0]!.headers['pnyx-supplier-allow']).toBe([TAG.opus, TAG.fable, TAG.sonnet].join(','))
    expect(fake.last()).toBe(`Recommends ${TAG.haiku}, which none of your models stands for · request unchanged`)
  })

  test('a recommendation not in the map, or none, leaves the request alone', async () => {
    const fake = await started(withMode('switch'))
    fake.routes.relay = recommends('someone-else')
    expect((await resolveOn(fake)).id).toBe('claude-opus-5-5')
    expect(fake.last()).toBe('Recommends someone-else, which none of your models stands for · request unchanged')
    fake.routes.relay = { ...recommends(TAG.haiku), body: { relay_data: {} } }
    await resolveOn(fake)
    expect(fake.last()).toBe('Gave no recommendation · request unchanged')
  })

  test('ask: the question goes to the TUI, and Switch moves the prompt', async () => {
    const fake = await started()
    fake.routes.relay = recommends(TAG.haiku)
    fake.core.step('ses_main', true)
    const resolved = fake.core.resolve({
      sessionID: 'ses_main',
      kind: 'primary',
      model: { providerID: 'anthropic', id: 'claude-opus-5-5' },
    })
    await flush()
    const [ask] = fake.asks()
    expect(ask).toMatchObject({ sessionID: 'ses_main', pick: 'Haiku', from: 'Opus' })
    expect(fake.core.snapshot('ses_main').asking).toMatchObject({ pick: 'Haiku', from: 'Opus' })
    fake.core.seen(ask!.id)
    await fake.clock.advance(5000)
    fake.core.press(ask!.id, 'yes')
    expect((await resolved).id).toBe('claude-haiku-5-5')
    expect(fake.last()).toBe('Switched Opus → Haiku')
    expect(fake.notices()).toEqual([])
    expect(fake.core.snapshot('ses_main').asking).toBeNull()
  })

  test('ask: Keep keeps the model', async () => {
    const fake = await started()
    fake.routes.relay = recommends(TAG.haiku)
    fake.core.step('ses_main', true)
    const resolved = fake.core.resolve({
      sessionID: 'ses_main',
      kind: 'primary',
      model: { providerID: 'anthropic', id: 'claude-opus-5-5' },
    })
    await flush()
    fake.core.seen(fake.asks()[0]!.id)
    await flush()
    fake.core.press(fake.asks()[0]!.id, 'no')
    expect((await resolved).id).toBe('claude-opus-5-5')
    expect(fake.last()).toBe('Recommends Haiku · kept Opus')
  })

  test('ask: a question left open closes after 30 s and keeps the model', async () => {
    const fake = await started()
    fake.routes.relay = recommends(TAG.haiku)
    fake.core.step('ses_main', true)
    const resolved = fake.core.resolve({
      sessionID: 'ses_main',
      kind: 'primary',
      model: { providerID: 'anthropic', id: 'claude-opus-5-5' },
    })
    await flush()
    fake.core.seen(fake.asks()[0]!.id)
    await fake.clock.advance(ASK_MS)
    expect((await resolved).id).toBe('claude-opus-5-5')
    expect(fake.last()).toBe('Recommends Haiku · kept Opus, ignored')
  })

  test('ask: with no TUI to show the question, the prompt goes on unasked', async () => {
    const fake = await started()
    fake.routes.relay = recommends(TAG.haiku)
    const model = await resolveOn(fake, { waitMs: SEEN_MS })
    expect(model.id).toBe('claude-opus-5-5')
    expect(fake.last()).toBe('Recommends Haiku · kept Opus, nobody to ask')
  })

  test('a press on a question already closed does nothing', async () => {
    const fake = await started()
    fake.routes.relay = recommends(TAG.haiku)
    await resolveOn(fake, { waitMs: SEEN_MS })
    expect(() => fake.core.press(fake.asks()[0]!.id, 'yes')).not.toThrow()
    expect(fake.last()).toBe('Recommends Haiku · kept Opus, nobody to ask')
  })

  test('a switch does not stick to a session with no model of its own', async () => {
    const fake = await started(withMode('switch'))
    fake.routes.relay = recommends(TAG.haiku)
    expect((await resolveOn(fake)).id).toBe('claude-haiku-5-5')
    // OpenCode starts the next prompt on the model the last step ran on.
    fake.routes.relay = recommends(TAG.opus)
    expect((await resolveOn(fake, { model: 'claude-haiku-5-5' })).id).toBe('claude-opus-5-5')
    expect(fake.last()).toBe('Confirms Opus')
  })

  test('a session with a model of its own starts where the user put it', async () => {
    const fake = await started({ ...withMode('switch'), sessions: { ses_main: { hasModel: true } } })
    fake.routes.relay = recommends(TAG.haiku)
    await resolveOn(fake)
    fake.routes.relay = recommends(TAG.haiku)
    expect((await resolveOn(fake, { model: 'claude-haiku-5-5' })).id).toBe('claude-haiku-5-5')
    expect(fake.last()).toBe('Confirms Haiku')
  })

  test('/pnyx mode sets the behavior for every session and later ones', async () => {
    const fake = await started()
    expect(await fake.core.command('ses_main', 'mode switch')).toBe(
      'PNYX now switches to the recommended model without asking.',
    )
    expect(fake.stored.behavior).toBe('switch')
    expect(await fake.core.command('ses_main', 'mode maybe')).toBe(
      'Unknown behavior "maybe". Use /pnyx mode observe, ask or switch.',
    )
  })
})

describe('answers that stop relays', () => {
  test('a 401 stops this session, refuses the next ones, and /pnyx clears it once PNYX answers', async () => {
    const fake = await started()
    fake.routes.relay = { status: 401, body: { message: 'token expired' } }
    await resolveOn(fake)
    expect(fake.core.snapshot('ses_main').line).toMatchObject({
      facts: ['Stopped for this session (token expired)'],
      color: 'red',
    })
    expect(fake.notices()).toEqual(['▲ Stopped for this session (token expired) · 0.0 s'])
    await resolveOn(fake)
    expect(fake.relays()).toHaveLength(1)
    expect(fake.core.snapshot('ses_two').line.facts).toEqual(['Token expired', 'No traces will be recorded'])

    fake.routes.relay = recommends(TAG.opus)
    await fake.core.command('ses_main', '')
    expect(fake.core.snapshot('ses_main').line.facts).toEqual(['Connected'])
    await resolveOn(fake)
    expect(fake.relays()).toHaveLength(2)
  })

  test('a charge for another model stops the session for good', async () => {
    const fake = await started()
    fake.routes.relay = { status: 200, headers: { 'Pnyx-Trace-Router': 't' } }
    await resolveOn(fake)
    await fake.core.command('ses_main', '')
    expect(fake.core.snapshot('ses_main').line.facts).toEqual([
      'Stopped for this session (PNYX ran another model and charged for it)',
    ])
  })

  test('a 429 pauses every call for its Retry-After, then relays again', async () => {
    const fake = await started()
    fake.routes.relay = { status: 429, headers: { 'Retry-After': '60' } }
    await resolveOn(fake, { waitMs: 0 })
    expect(fake.core.snapshot('ses_main').line).toMatchObject({
      facts: ['Rate limited (retry in 1 min)'],
      command: '/pnyx',
    })
    fake.routes.relay = recommends(TAG.opus)
    await resolveOn(fake)
    expect(fake.relays()).toHaveLength(1)
    await fake.clock.advance(60_000)
    await resolveOn(fake)
    expect(fake.relays()).toHaveLength(2)
  })

  test('a 429 never pauses longer than 15 minutes', async () => {
    const fake = await started()
    fake.routes.relay = { status: 429, headers: { 'Retry-After': '86400' } }
    await resolveOn(fake, { waitMs: 0 })
    expect(fake.core.inspect('ses_main').shared.limitedUntil).toBe(fake.clock.now() + RETRY_MS)
  })

  test('a prompt PNYX already answered keeps its model while paused', async () => {
    const fake = await started(withMode('switch'))
    fake.routes.relay = recommends(TAG.haiku)
    await resolveOn(fake)
    fake.routes.relay = { status: 429 }
    await resolveOn(fake, { first: false, model: 'claude-haiku-5-5' })
    expect((await resolveOn(fake, { first: false, model: 'claude-haiku-5-5' })).id).toBe('claude-haiku-5-5')
  })
})

describe('turning it off', () => {
  test('/pnyx off stops this session only; /pnyx on sends again', async () => {
    const fake = await started()
    expect(await fake.core.command('ses_main', 'off')).toBe(
      'PNYX is off for this session: no conversation goes to PNYX. /pnyx on sends again.',
    )
    await resolveOn(fake)
    await resolveOn(fake, { sessionID: 'ses_two' })
    expect(fake.relays().map(one => one.headers['x-claude-code-session-id'])).toEqual(['ses_two'])
    expect(fake.core.snapshot('ses_main').line).toMatchObject({ facts: ['Off for this session'], command: '/pnyx on' })
    expect(await fake.core.command('ses_main', 'on')).toBe('PNYX is on for this session.')
    await resolveOn(fake)
    expect(fake.relays()).toHaveLength(2)
  })

  test('/pnyx off project keeps the project off in later sessions, and its subagents too', async () => {
    const fake = await started({ ...READY, sessions: { ses_child: { parentID: 'ses_main' } } })
    expect(await fake.core.command('ses_main', 'off project')).toBe(
      'PNYX is off for my-app, now and in later sessions. /pnyx on project undoes it.',
    )
    expect(fake.stored.projectsOff).toEqual(['/home/me/my-app'])

    const later = fakeOpenCode({ stored: fake.stored })
    await later.core.start()
    await resolveOn(later, { sessionID: 'ses_new' })
    expect(later.relays()).toEqual([])
    expect(later.core.snapshot('ses_new').line).toMatchObject({
      facts: ['Off for this project'],
      command: '/pnyx on project',
    })

    expect(await later.core.command('ses_new', 'on')).toBe(
      'PNYX is on for this session; my-app stays off for later ones.',
    )
    expect(await later.core.command('ses_new', 'on project')).toBe('PNYX is on again for my-app.')
    expect(later.stored.projectsOff).toEqual([])
  })

  test('the spend is hidden while off', async () => {
    const fake = await started()
    fake.core.step('ses_main', true)
    fake.core.stepStarted('ses_main', 'msg_1', { providerID: 'anthropic', id: 'claude-opus-5-5' }, fake.clock.now())
    await fake.core.stepEnded(
      'msg_1',
      { input: 1000, output: 1000, cache: { read: 0, write: 0 } },
      fake.clock.now(),
      true,
      0.02,
    )
    expect(fake.core.snapshot('ses_main').spent).toBe('$0.02 · Opus ×1')
    await fake.core.command('ses_main', 'off')
    expect(fake.core.snapshot('ses_main').spent).toBeNull()
  })
})

describe('usage and spend', () => {
  test('a usage update goes with the token its relay went with, even after a login', async () => {
    const world: World = { ...READY }
    const fake = await started(world)
    fake.routes.relay = recommends(TAG.opus, 'trace-42')
    await resolveOn(fake)
    const t = fake.clock.now()
    fake.core.stepStarted('ses_main', 'msg_1', { providerID: 'anthropic', id: 'claude-opus-5-5' }, t)
    world.token = 'fake-token-after-login-456'
    await fake.core.command('ses_other', '')
    await fake.core.stepEnded('msg_1', { input: 10, output: 5, cache: { read: 0, write: 0 } }, t + 900, true)
    expect(fake.usages().map(one => one.headers['authorization'])).toEqual([`Bearer ${TOKEN}`])
  })

  test("each step's usage goes to its trace, timed from the dispatch", async () => {
    const fake = await started()
    fake.routes.relay = recommends(TAG.opus, 'trace-42')
    await resolveOn(fake)
    const t = fake.clock.now()
    fake.core.stepStarted('ses_main', 'msg_1', { providerID: 'anthropic', id: 'claude-opus-5-5' }, t)
    fake.core.firstToken('msg_1', t + 300)
    await fake.core.stepEnded('msg_1', { input: 10, output: 5, cache: { read: 200, write: 30 } }, t + 900, true)
    const [usage] = fake.usages()
    expect(usage!.path).toBe('/traces/trace-42/update-usage')
    expect(JSON.parse(usage!.body)).toEqual({
      prompt_tokens: 240,
      completion_tokens: 5,
      cached_tokens: 200,
      cache_creation_tokens: 30,
      time_to_first_token_ms: 300,
      total_generation_time_ms: 900,
      status_code: 200,
    })
  })

  test('a failed step reports its times with no usage and no status', async () => {
    const fake = await started()
    await resolveOn(fake)
    fake.core.stepStarted('ses_main', 'msg_1', { providerID: 'anthropic', id: 'claude-opus-5-5' }, fake.clock.now())
    await fake.core.stepEnded('msg_1', null, fake.clock.now() + 50, false)
    expect(JSON.parse(fake.usages()[0]!.body)).toMatchObject({
      prompt_tokens: -1,
      time_to_first_token_ms: -1,
      total_generation_time_ms: 50,
    })
    expect(JSON.parse(fake.usages()[0]!.body).status_code).toBeUndefined()
  })

  test("a step with no relay is counted in the spend, at OpenCode's cost, and reports nothing", async () => {
    const fake = await started({ ...READY, token: '' })
    fake.core.stepStarted('ses_main', 'msg_1', { providerID: 'anthropic', id: 'claude-haiku-5-5' }, 0)
    await fake.core.stepEnded('msg_1', { input: 1_000_000, output: 0, cache: { read: 0, write: 0 } }, 1, true, 0.5)
    fake.core.stepStarted('ses_main', 'msg_2', { providerID: 'lab', id: 'my-finetune' }, 2)
    await fake.core.stepEnded('msg_2', { input: 10, output: 0, cache: { read: 0, write: 0 } }, 3, true, 0)
    expect(fake.usages()).toEqual([])
    expect(fake.core.snapshot('ses_main').spent).toBe('$0.50 · Haiku ×1 · my-finetune ×1')
  })

  test('a cost is shown to the cent, and under half a cent as <$0.01', () => {
    expect(formatCost(0.4438)).toBe('$0.44')
    expect(formatCost(1.2)).toBe('$1.20')
    expect(formatCost(0.0003)).toBe('<$0.01')
  })

  test("a subagent's steps are not in the spend", async () => {
    const fake = await started({ ...READY, sessions: { ses_child: { parentID: 'ses_main' } } })
    await fake.core.sessionCreated('ses_child', 'ses_main')
    fake.core.stepStarted('ses_child', 'msg_1', { providerID: 'anthropic', id: 'claude-opus-5-5' }, 0)
    await fake.core.stepEnded('msg_1', { input: 1000, output: 0, cache: { read: 0, write: 0 } }, 1, true, 1)
    expect(fake.core.snapshot('ses_child').spent).toBeNull()
  })

  test('a usage update answered 429 pauses PNYX', async () => {
    const fake = await started()
    await resolveOn(fake)
    fake.routes.traces = { status: 429, headers: { 'Retry-After': '30' } }
    fake.core.stepStarted('ses_main', 'msg_1', { providerID: 'anthropic', id: 'claude-opus-5-5' }, 0)
    await fake.core.stepEnded('msg_1', null, 1, false)
    expect(fake.core.inspect('ses_main').shared.limitedUntil).toBe(fake.clock.now() + 30_000)
  })
})

describe('setup', () => {
  test('the URL takes https, or http on localhost, and never a user name', async () => {
    const fake = await started()
    expect(await fake.core.setUrl('gateway')).toBe('"gateway" is not a URL: it was not saved.')
    const refused =
      '"http://gateway.example.com" was not saved: use an https:// URL with no user name (http:// only for localhost).'
    expect(await fake.core.setUrl('http://gateway.example.com')).toBe(refused)
    expect(await fake.core.setUrl('https://me@gateway.example.com')).toBe(
      '"https://me@gateway.example.com" was not saved: use an https:// URL with no user name (http:// only for localhost).',
    )
    expect(fake.stored.url).toBeUndefined()
    expect(await fake.core.setUrl('http://localhost:8080/')).toBeNull()
    expect(fake.stored.url).toBe('http://localhost:8080')
    expect(fake.received.slice(-2).map(one => one.path)).toEqual([
      '/insights/models?service=text-generation',
      '/relay/text-generation/v1/models',
    ])
  })

  test('a URL in the plugin options is the default until /pnyx setup sets one', async () => {
    const fake = await started({ ...READY, url: 'http://127.0.0.1:4100/' })
    expect(fake.received[0]!.path).toBe('/insights/models?service=text-generation')
    expect(fake.core.snapshot('ses_main').url).toBe('http://127.0.0.1:4100')
    const refused = await started({ ...READY, url: 'http://gateway.example.com' })
    expect(refused.core.snapshot('ses_main').url).toBe('https://gateway.pnyxai.com')
    expect(refused.logs).toEqual([
      '"http://gateway.example.com" was not saved: use an https:// URL with no user name (http:// only for localhost).',
    ])
  })

  test('/pnyx setup defaults: the gateway, Ask and the models PNYX proposes; the key is untouched', async () => {
    const other = { ...MAP, 'anthropic/claude-haiku-5-5': null }
    const fake = await started({
      locals: [...LOCALS, google('gemini-3.6-flash', 'Gemini 3.6 Flash', 0.3, 2.5)],
      stored: { map: other, url: 'http://localhost:1', behavior: 'switch' },
    })
    expect(await fake.core.command('ses_main', 'setup defaults')).toBe(
      'PNYX defaults: URL https://gateway.pnyxai.com, mode Ask, the models PNYX proposes. The API key is unchanged.',
    )
    expect(fake.stored.map).toEqual({ 'google/gemini-3.6-flash': pnyx('google/gemini-3-flash-preview') })
    expect(fake.stored.url).toBeUndefined()
    expect(fake.stored.behavior).toBeUndefined()
  })

  test('/pnyx setup defaults with no map yet saves the map PNYX proposes', async () => {
    const fake = await started({
      locals: [...LOCALS, google('gemini-3.6-flash', 'Gemini 3.6 Flash', 0.3, 2.5)],
      stored: {},
    })
    expect(await fake.core.command('ses_main', 'setup defaults')).toBe(
      'PNYX defaults: URL https://gateway.pnyxai.com, mode Ask, the models PNYX proposes. The API key is unchanged.',
    )
    expect(fake.stored.map).toEqual({ 'google/gemini-3.6-flash': pnyx('google/gemini-3-flash-preview') })
  })

  test('the setup lists every model OpenCode offers with its PNYX model and where it comes from', async () => {
    const fake = await started({
      stored: {
        map: { 'anthropic/claude-haiku-5-5': MAP['anthropic/claude-haiku-5-5'], 'anthropic/claude-opus-5-5': null },
      },
      locals: [...LOCALS.slice(0, 3), ...GEMINI, google('gemini-3.6-flash', 'Gemini 3.6 Flash', 0.3, 2.5)],
      models: { 'anthropic/claude-sonnet-5-5': 'x-ai/grok-4.5' },
    })
    const listed = fake.core.snapshot('ses_main').locals.map(one => [one.key, one.pnyx?.model_name ?? null, one.source])
    expect(listed).toEqual([
      ['anthropic/claude-haiku-5-5', 'anthropic/claude-haiku-4.5', 'chosen'],
      ['anthropic/claude-sonnet-5-5', 'x-ai/grok-4.5', 'option'],
      ['anthropic/claude-opus-5-5', null, 'chosen'],
      ['google/gemini-3.1-pro-preview', 'google/gemini-3.1-pro-preview', 'name'],
      ['google/gemini-3-flash-preview', 'google/gemini-3-flash-preview', 'name'],
      ['google/gemini-3.6-flash', 'google/gemini-3-flash-preview', 'suggested'],
    ])
  })

  test('/pnyx balance reads the balance, and with no token makes no request', async () => {
    const fake = await started()
    expect(await fake.core.command('ses_main', 'balance')).toBe(
      'PNYX balance: USD 12.4000 (plan 10.0000, credit 2.4000) · https://app.pnyxai.com',
    )
    const none = await started({ ...READY, token: '' })
    expect(await none.core.command('ses_main', 'balance')).toBe(
      'PNYX balance not read: there is no token. To set it, run opencode auth login pnyx.',
    )
    expect(none.received).toEqual([])
  })

  test('/pnyx models lists each model OpenCode offers and the PNYX model it stands for', async () => {
    const fake = await started({
      ...READY,
      locals: [...LOCALS, google('gemini-3-flash-preview', 'Gemini 3 Flash', 0.5, 3)],
    })
    expect(await fake.core.command('ses_main', 'models')).toBe(
      [
        'PNYX models, for each of your models:',
        'Haiku (anthropic) → anthropic/claude-haiku-4.5',
        'Sonnet (anthropic) → anthropic/claude-sonnet-4.6',
        'Opus (anthropic) → x-ai/grok-4.5',
        'Fable (anthropic) → deepseek/deepseek-v4.1-flash',
        'Gemini 3 Flash (google) → google/gemini-3-flash-preview (same name)',
        'Change them with /pnyx setup',
      ].join('\n'),
    )
  })

  test('/pnyx says the status in the band words', async () => {
    const fake = await started()
    const text = await fake.core.command('ses_main', '')
    expect(text.split('\n').slice(0, 5)).toEqual([
      'PNYX v9.9.9 · https://gateway.pnyxai.com',
      'Status: Connected',
      'API key: Set',
      'Mode: Ask',
      'Balance: $24.9600',
    ])
  })
})

test('a token set after the start is kept out of errors as well', async () => {
  const world: World = { ...READY, token: '' }
  const fake = await started(world)
  world.token = 'fake-token-set-later-789'
  fake.routes.relay = new Error('connect ECONNREFUSED with fake-token-set-later-789') as never
  await resolveOn(fake)
  expect(JSON.stringify([fake.core.snapshot('ses_main'), fake.emitted, fake.logs])).not.toContain(
    'fake-token-set-later-789',
  )
})

test('a token changed during a relay is kept out of its error', async () => {
  const world: World = { ...READY }
  const fake = await started(world)
  fake.routes.relay = { status: 0, delayMs: 1_000, error: new Error(`boom with ${TOKEN}`) } as never
  fake.core.step('ses_main', true)
  const first = fake.core.resolve({
    sessionID: 'ses_main',
    kind: 'primary',
    model: { providerID: 'anthropic', id: 'claude-opus-5-5' },
  })
  await flush()
  expect(fake.relays()).toHaveLength(1)
  world.token = 'fake-token-after-login-456'
  await fake.core.command('ses_other', '')
  await fake.clock.advance(10_000)
  await first
  const everything = JSON.stringify([
    fake.core.snapshot('ses_main'),
    fake.emitted,
    fake.logs,
    await fake.core.command('ses_main', ''),
  ])
  expect(everything).toContain('boom')
  expect(everything).not.toContain(TOKEN)
})

test('the token never reaches the band, a notice, the status or a log', async () => {
  const fake = await started()
  fake.routes.relay = new Error(`connect ECONNREFUSED with ${TOKEN}`) as never
  await resolveOn(fake)
  fake.routes.relay = { status: 401, body: { message: `bad token ${TOKEN}` } }
  await fake.core.command('ses_main', 'on')
  await resolveOn(fake)
  const everything = JSON.stringify([
    fake.core.snapshot('ses_main'),
    fake.emitted,
    fake.logs,
    await fake.core.command('ses_main', ''),
  ])
  expect(everything).not.toContain(TOKEN)
})
