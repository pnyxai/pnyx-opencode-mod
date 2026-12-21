import { afterAll, beforeAll, expect, test } from 'bun:test'

import { fetchHttp, printable, send } from '../src/http'
import type { Http } from '../src/http'
import { checkHealth, fetchBalance, fetchModels, fetchRouterModels } from '../src/insights'
import { MODELS } from './fixtures'
import { startGateway } from './gateway-stub'
import type { Gateway } from './gateway-stub'

const TOKEN = 'fake-token-for-tests-123'
let gateway: Gateway
beforeAll(() => (gateway = startGateway()))
afterAll(() => gateway.stop())

const connection = () => ({ url: gateway.url, token: TOKEN })

test('the models read tests the token and carries the balance', async () => {
  gateway.routes.models = { status: 200, body: MODELS, headers: { 'Pnyx-Budget-Total-Usd': '3.5' } }
  const { check, models, balance } = await fetchModels(fetchHttp, connection())
  expect(check).toEqual({ kind: 'ok' })
  expect(models).toEqual(MODELS)
  expect(balance).toBe('3.5')
  expect(gateway.received.at(-1)!.path).toBe('/insights/models?service=text-generation')
  expect(gateway.received.at(-1)!.headers['authorization']).toBe(`Bearer ${TOKEN}`)
})

for (const [status, body, check] of [
  [401, { message: 'token expired' }, { kind: 'invalid-token', reason: 'token expired' }],
  [401, {}, { kind: 'invalid-token', reason: 'invalid token' }],
  [402, { message: 'insufficient budget' }, { kind: 'no-balance', reason: 'insufficient budget' }],
  [403, {}, { kind: 'forbidden' }],
  [500, {}, { kind: 'unreachable', reason: 'HTTP 500' }],
  [302, {}, { kind: 'unreachable', reason: 'HTTP 302' }],
] as const) {
  test(`a models read answered ${status} reads as ${check.kind}`, async () => {
    gateway.routes.models = { status, body }
    expect((await fetchModels(fetchHttp, connection())).check).toEqual(check)
  })
}

test('a redirect is not followed, so the token never goes where it points', async () => {
  gateway.routes.models = { status: 307, headers: { Location: 'http://example.invalid/steal' } }
  expect((await fetchModels(fetchHttp, connection())).check).toEqual({ kind: 'unreachable', reason: 'HTTP 307' })
})

test('a 429 says how long PNYX asked to wait', async () => {
  gateway.routes.models = { status: 429, headers: { 'Retry-After': '90' } }
  expect((await fetchModels(fetchHttp, connection())).check).toEqual({ kind: 'rate-limited', ms: 90_000 })
})

test('/healthz carries no token', async () => {
  gateway.routes.healthz = { status: 200 }
  expect(await checkHealth(fetchHttp, connection())).toBeNull()
  expect(gateway.received.at(-1)!.headers['authorization']).toBeUndefined()
  gateway.routes.healthz = { status: 503 }
  expect(await checkHealth(fetchHttp, connection())).toBe('HTTP 503')
})

test('the balance reads total, plan and credit', async () => {
  expect(await fetchBalance(fetchHttp, connection())).toEqual({ kind: 'read', total: 12.4, plan: 10, credit: 2.4 })
  gateway.routes.budget = { status: 402, body: { message: 'no budget available' } }
  expect(await fetchBalance(fetchHttp, connection())).toEqual({ kind: 'refused', reason: 'no budget available' })
  gateway.routes.budget = { status: 429, body: {} }
  expect(await fetchBalance(fetchHttp, connection())).toEqual({ kind: 'busy', reason: 'too many requests' })
  gateway.routes.budget = { status: 200, body: { data: {} } }
  expect(await fetchBalance(fetchHttp, connection())).toEqual({ kind: 'failed', reason: 'unexpected answer' })
})

test('a network error never shows the token', async () => {
  const leaky: Http = async () => {
    throw new Error(`TypeError: fetch to http://x?token=${TOKEN} failed: ECONNREFUSED`)
  }
  const answer = await send(leaky, connection(), '/insights/models')
  expect(answer).toEqual({ error: 'connection refused' })
  const other: Http = async () => {
    throw new Error(`boom ${TOKEN}`)
  }
  expect(await send(other, connection(), '/x')).toEqual({ error: 'boom [token]' })
})

test('text from PNYX is drawn as plain words: no escapes, one line, cut at 120', () => {
  expect(printable('\x1b[31mred\x1b[0m\nnext\tline')).toBe('red next line')
  expect(printable('\x1b]8;;http://evil\x07link\x1b]8;;\x07')).toBe('link')
  expect(printable('x'.repeat(200))).toHaveLength(120)
  expect(printable('x'.repeat(200)).endsWith('…')).toBe(true)
})

test('the models PNYX routes are read from its OpenAI list, with a length only when PNYX knows it', async () => {
  gateway.routes.routerModels = {
    status: 200,
    body: {
      object: 'list',
      data: [
        { id: 'PNYX/router', max_model_len: null },
        { id: 'PNYX/pocket_network', max_model_len: 131072 },
        { id: '', max_model_len: 1 },
        { max_model_len: 2 },
      ],
    },
  }
  expect(await fetchRouterModels(fetchHttp, connection())).toEqual({
    models: [
      { id: 'PNYX/router', maxModelLen: null },
      { id: 'PNYX/pocket_network', maxModelLen: 131072 },
    ],
  })
  expect(gateway.received.at(-1)!.path).toBe('/relay/text-generation/v1/models')
  expect(gateway.received.at(-1)!.headers['authorization']).toBe(`Bearer ${TOKEN}`)
})

for (const [reply, error] of [
  [{ status: 401, body: { message: 'token expired' } }, 'token expired'],
  [{ status: 500 }, 'HTTP 500'],
  [{ status: 200, body: { object: 'list' } }, 'unexpected answer'],
] as const) {
  test(`a models list answered ${reply.status} gives why: ${error}`, async () => {
    gateway.routes.routerModels = reply
    expect(await fetchRouterModels(fetchHttp, connection())).toEqual({ error })
  })
}
