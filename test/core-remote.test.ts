/**
 * Remote mode, in its two cases: a routing profile with no remote model, where
 * PNYX only recommends a local one, and one with a remote model, where PNYX runs it and
 * answers in its place.
 */
import { describe, expect, test } from 'bun:test'

import { SEEN_MS } from '../src/core'
import type { Outgoing } from '../src/core'
import { toMapped } from '../src/map'
import type { MappedModel } from '../src/types'
import { MODELS } from './fixtures'
import { recommends, remoteAnswer } from './gateway-stub'
import { fakeOpenCode, flush, TOKEN } from './harness'
import type { Fake, World } from './harness'

const pnyx = (name: string): MappedModel => toMapped(MODELS.find(one => one.model_name === name) as MappedModel)
/** The user's map for the harness's Anthropic models; the ollama one goes by its name. */
const HAIKU = pnyx('anthropic/claude-haiku-4.5')
const OPUS = pnyx('x-ai/grok-4.5')
const MAP = { 'anthropic/claude-haiku-5-5': HAIKU, 'anthropic/claude-opus-5-5': OPUS }
const TAG = { haiku: 'claude-haiku-4.5', opus: 'grok-4.5' }
const TOKENS = { input: 10, output: 5, cache: { read: 0, write: 0 } }

const REMOTE: World = { stored: { map: MAP, behavior: 'switch' }, remote: true }

async function started(world: World = REMOTE): Promise<Fake> {
  const fake = fakeOpenCode(world)
  await fake.core.start()
  return fake
}

const anthropicRequest = (sessionID = 'ses_main', model = 'claude-opus-5-5', kind = 'primary'): Outgoing => ({
  sessionID,
  kind,
  model: { providerID: 'anthropic', id: model },
  url: 'https://api.anthropic.com/v1/messages',
  body: JSON.stringify({
    model,
    system: [{ type: 'text', text: 'You are OpenCode.' }],
    tools: [{ name: 'read', input_schema: {} }],
    messages: [{ role: 'user', content: 'What colour is a ripe banana?' }],
    stream: true,
  }),
})

/** One model request of the agent loop: resolve, then OpenCode's `http.request`, then the step. */
async function requestOn(
  fake: Fake,
  { sessionID = 'ses_main', first = true, model = 'claude-opus-5-5', message = 'msg_1' } = {},
) {
  fake.core.step(sessionID, first)
  const resolved = await fake.core.resolve({
    sessionID,
    kind: 'primary',
    model: { providerID: 'anthropic', id: model },
  })
  const response = await fake.core.request(anthropicRequest(sessionID, resolved.id))
  fake.core.stepStarted(sessionID, message, resolved, fake.clock.now())
  return { resolved, response }
}

describe('remote mode is off unless the option turns it on', () => {
  test('without it, the http hook sends nothing and the request goes on', async () => {
    const fake = await started({ stored: { map: MAP } })
    expect(await fake.core.request(anthropicRequest())).toBeNull()
    expect(fake.relays()).toEqual([])
    expect(fake.core.snapshot('ses_main').line.facts).toEqual(['Connected'])
  })

  test('with it, the band says so and the resolve hook sends nothing', async () => {
    const fake = await started()
    expect(fake.core.snapshot('ses_main').line.facts).toEqual(['Connected', 'Remote models on'])
    fake.core.step('ses_main', true)
    await fake.core.resolve({
      sessionID: 'ses_main',
      kind: 'primary',
      model: { providerID: 'anthropic', id: 'claude-opus-5-5' },
    })
    expect(fake.relays()).toEqual([])
  })
})

describe('a profile with a remote model: PNYX runs it and answers', () => {
  test('OpenCode gets the remote answer, so no local call is made', async () => {
    const fake = await started({ ...REMOTE, routes: { relay: remoteAnswer() } })
    const { response } = await requestOn(fake)
    expect(response).not.toBeNull()
    expect(await response!.text()).toContain('fake answer from remote gpt-x')
    expect(response!.headers.get('content-type')).toBe('text/event-stream')
    expect(fake.last()).toBe('Remote gpt-x answered · $0.0040')
  })

  test('PNYX gets the whole request and every local model, with no allow list', async () => {
    const fake = await started({ ...REMOTE, routes: { relay: remoteAnswer() } })
    await requestOn(fake)
    const [sent] = fake.relays()
    const body = JSON.parse(sent!.body)
    expect(sent!.path).toBe('/relay/text-generation/v1/messages')
    expect(body).toMatchObject({ model: 'PNYX/router', stream: true, tools: [{ name: 'read', input_schema: {} }] })
    expect(sent!.headers['pnyx-supplier-allow']).toBeUndefined()
    expect(sent!.headers['pnyx-local-suppliers']).toBe(
      [
        `${TAG.opus};${OPUS.max_model_len};5;25;0.5`,
        `${TAG.haiku};${HAIKU.max_model_len};1;5;0.1`,
        'qwen3.8-flash;1000000',
      ].join(','),
    )
  })

  test('the spend adds the exact charge, and no usage report goes out', async () => {
    const fake = await started({ ...REMOTE, routes: { relay: remoteAnswer() } })
    await requestOn(fake)
    await fake.core.stepEnded('msg_1', TOKENS, fake.clock.now() + 500, true)
    const { session, shared } = fake.core.inspect('ses_main')
    expect(session.spend).toEqual({ cost: 0.004, requests: {}, remote: 1, routed: 0 })
    expect(session.relays).toMatchObject({ remote: 1, recommended: 0 })
    expect(shared.balance).toBe('24.95')
    expect(fake.usages()).toEqual([])
    expect(fake.core.snapshot('ses_main').spent).toBe('<$0.01 · Remote ×1')
  })

  test("a step OpenCode starts before the hook runs still gets the hook's answer", async () => {
    const fake = await started({ ...REMOTE, routes: { relay: remoteAnswer() } })
    fake.core.step('ses_main', true)
    await fake.core.resolve({
      sessionID: 'ses_main',
      kind: 'primary',
      model: { providerID: 'anthropic', id: 'claude-opus-5-5' },
    })
    fake.core.stepStarted('ses_main', 'msg_1', { providerID: 'anthropic', id: 'claude-opus-5-5' }, fake.clock.now())
    await fake.core.request(anthropicRequest())
    await fake.core.stepEnded('msg_1', TOKENS, fake.clock.now() + 500, true)
    expect(fake.core.inspect('ses_main').session.spend).toEqual({ cost: 0.004, requests: {}, remote: 1, routed: 0 })
    expect(fake.usages()).toEqual([])
  })

  test("a subagent's request may be answered remotely too, and its charge stays out of the session's spend", async () => {
    const fake = await started({
      ...REMOTE,
      routes: { relay: remoteAnswer() },
      sessions: { ses_sub: { parentID: 'ses_main' } },
    })
    const { response } = await requestOn(fake, { sessionID: 'ses_sub' })
    expect(response).not.toBeNull()
    expect(fake.relays()[0]!.headers['x-claude-code-session-id']).toBe('ses_main')
    expect(fake.core.inspect('ses_sub').session.spend.cost).toBe(0)
  })
})

describe('a profile with no remote model: PNYX recommends a local one', () => {
  test('the request goes on to its provider and the trace gets its usage', async () => {
    const fake = await started({ ...REMOTE, routes: { relay: recommends(TAG.haiku, 'trace-local') } })
    const { response } = await requestOn(fake)
    expect(response).toBeNull()
    await fake.core.stepEnded('msg_1', TOKENS, fake.clock.now() + 500, true)
    expect(fake.usages().map(one => one.path)).toEqual(['/traces/trace-local/update-usage'])
    expect(fake.core.inspect('ses_main').session.relays).toMatchObject({ recommended: 1, remote: 0 })
  })

  test("a remote request's time is measured on a clock the system time cannot move back", async () => {
    const fake = await started({ ...REMOTE, routes: { relay: { ...recommends(TAG.haiku), delayMs: 700 } } })
    fake.core.step('ses_main', true)
    const resolved = await fake.core.resolve({
      sessionID: 'ses_main',
      kind: 'primary',
      model: { providerID: 'anthropic', id: 'claude-opus-5-5' },
    })
    const response = fake.core.request(anthropicRequest('ses_main', resolved.id))
    await fake.clock.advance(300)
    fake.clock.setWall(-5_000)
    await fake.clock.advance(400)
    await response
    expect(fake.notices()).toEqual(['⇄ Switched Opus 5.5 → Haiku 5.5 from the next request · 0.7 s'])
  })

  test("in Switch mode the pick holds from the prompt's next request, then the next prompt starts over", async () => {
    const fake = await started({ ...REMOTE, routes: { relay: recommends(TAG.haiku) } })
    const first = await requestOn(fake)
    expect(first.resolved.id).toBe('claude-opus-5-5')
    expect(fake.last()).toBe('Switched Opus 5.5 → Haiku 5.5 from the next request')
    expect(fake.notices()).toEqual(['⇄ Switched Opus 5.5 → Haiku 5.5 from the next request · 0.0 s'])
    const second = await requestOn(fake, { first: false, model: 'claude-opus-5-5', message: 'msg_2' })
    expect(second.resolved.id).toBe('claude-haiku-5-5')
    // Only the prompt's first answer decides.
    expect(fake.notices()).toHaveLength(1)
    const next = await requestOn(fake, { first: true, model: 'claude-haiku-5-5', message: 'msg_3' })
    expect(next.resolved.id).toBe('claude-opus-5-5')
  })

  test('in Observe mode the pick is only shown', async () => {
    const fake = await started({
      ...REMOTE,
      stored: { map: MAP, behavior: 'observe' },
      routes: { relay: recommends(TAG.haiku) },
    })
    await requestOn(fake)
    expect(fake.last()).toBe('Recommends Haiku 5.5')
    expect((await requestOn(fake, { first: false, message: 'msg_2' })).resolved.id).toBe('claude-opus-5-5')
  })

  test('in Ask mode the request is not held while the question is open; a yes moves the next one', async () => {
    const fake = await started({
      ...REMOTE,
      stored: { map: MAP, behavior: 'ask' },
      routes: { relay: recommends(TAG.haiku) },
    })
    const { response } = await requestOn(fake)
    expect(response).toBeNull()
    const [ask] = fake.asks()
    expect(ask).toMatchObject({ pick: 'Haiku 5.5', from: 'Opus 5.5' })
    fake.core.seen(ask!.id)
    await flush()
    fake.core.press(ask!.id, 'yes')
    await fake.clock.advance(SEEN_MS)
    expect(fake.last()).toBe('Switched Opus 5.5 → Haiku 5.5 from the next request')
    expect((await requestOn(fake, { first: false, message: 'msg_2' })).resolved.id).toBe('claude-haiku-5-5')
  })

  test('a pick of another provider is only shown: a session keeps one provider', async () => {
    const fake = await started({ ...REMOTE, routes: { relay: recommends('qwen3.8-flash') } })
    await requestOn(fake)
    expect(fake.last()).toBe('Recommends Qwen 3.8 Flash (ollama) · kept Opus 5.5, another provider')
    expect((await requestOn(fake, { first: false, message: 'msg_2' })).resolved.id).toBe('claude-opus-5-5')
  })

  test('the model in use is confirmed', async () => {
    const fake = await started({
      ...REMOTE,
      routes: { relay: recommends(TAG.opus) },
    })
    await requestOn(fake)
    expect(fake.last()).toBe('Confirms Opus 5.5')
  })
})

describe('what remote mode leaves to the provider', () => {
  test("OpenCode's own requests, such as titles, never go to PNYX", async () => {
    const fake = await started({ ...REMOTE, routes: { relay: remoteAnswer() } })
    expect(await fake.core.request(anthropicRequest('ses_main', 'claude-haiku-5-5', 'title'))).toBeNull()
    expect(fake.relays()).toEqual([])
  })

  test('a format PNYX does not take goes on, and the band says why', async () => {
    const fake = await started({ ...REMOTE, routes: { relay: remoteAnswer() } })
    const outgoing = { ...anthropicRequest(), url: 'https://example.test/v1beta/models/x:streamGenerateContent' }
    expect(await fake.core.request(outgoing)).toBeNull()
    expect(fake.relays()).toEqual([])
    expect(fake.last()).toBe("Not sent: PNYX takes no requests in anthropic's format")
  })

  test('a session turned off sends nothing', async () => {
    const fake = await started({ ...REMOTE, routes: { relay: remoteAnswer() } })
    await fake.core.command('ses_main', 'off')
    expect(await fake.core.request(anthropicRequest())).toBeNull()
    expect(fake.relays()).toEqual([])
  })

  test('a 402 stops the session, and its next request goes straight to the provider', async () => {
    const fake = await started({
      ...REMOTE,
      routes: { relay: { status: 402, body: { message: 'insufficient balance' } } },
    })
    expect((await requestOn(fake)).response).toBeNull()
    expect(fake.core.snapshot('ses_main').line.facts).toEqual(['Stopped for this session (insufficient balance)'])
    expect((await requestOn(fake, { first: false, message: 'msg_2' })).response).toBeNull()
    expect(fake.relays()).toHaveLength(1)
  })

  test('once PNYX fails a request, the rest of the prompt goes straight to the provider; the next prompt asks again', async () => {
    const fake = await started({ ...REMOTE, routes: { relay: new Error('connect ECONNREFUSED') as never } })
    expect((await requestOn(fake)).response).toBeNull()
    expect((await requestOn(fake, { first: false, message: 'msg_2' })).response).toBeNull()
    expect(fake.relays()).toHaveLength(1)
    await requestOn(fake, { message: 'msg_3' })
    expect(fake.relays()).toHaveLength(2)
  })

  test('with no token, nothing is sent', async () => {
    const fake = await started({ ...REMOTE, token: '', routes: { relay: remoteAnswer() } })
    expect(await fake.core.request(anthropicRequest())).toBeNull()
    expect(fake.received).toEqual([])
  })
})

test('a token changed during a remote request is kept out of its error', async () => {
  const world: World = { ...REMOTE }
  const fake = await started(world)
  fake.routes.relay = { status: 0, delayMs: 1_000, error: new Error(`boom with ${TOKEN}`) } as never
  fake.core.step('ses_main', true)
  const pending = fake.core.request(anthropicRequest())
  await flush()
  expect(fake.relays()).toHaveLength(1)
  world.token = 'fake-token-after-login-456'
  await fake.core.command('ses_other', '')
  await fake.clock.advance(10_000)
  await pending
  const everything = JSON.stringify([
    fake.core.snapshot('ses_main'),
    fake.emitted,
    fake.logs,
    await fake.core.command('ses_main', ''),
  ])
  expect(everything).toContain('boom')
  expect(everything).not.toContain(TOKEN)
})
