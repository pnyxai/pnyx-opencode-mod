import { describe, expect, test } from 'bun:test'

import type { Connection } from '../src/http'
import { proposeMap } from '../src/map'
import {
  askRemote,
  formatPathOf,
  forOpenCode,
  localRows,
  normalized,
  priceSegments,
  rowOfTag,
  suppliersOf,
} from '../src/remote'
import type { Fetch, LocalModel, Row } from '../src/remote'
import { MODELS, SCORES } from './fixtures'
import { recommends, remoteAnswer } from './gateway-stub'

const CONNECTION: Connection = {
  url: 'http://pnyx.test',
  token: 'pnyx-token-123456',
  agent: 'pnyx-opencode-mod/9 opencode/2',
}

const local = (providerID: string, id: string, prices: LocalModel['prices'] = {}): LocalModel => ({
  providerID,
  id,
  name: id,
  prices,
})

describe('the local models a request declares', () => {
  test('names compare without provider, case, punctuation, date or latest', () => {
    expect(normalized('anthropic/claude-haiku-4.5')).toBe('claude-haiku-4-5')
    expect(normalized('Claude_Haiku_4.5-20251001')).toBe('claude-haiku-4-5')
    expect(normalized('qwen3.8-flash:latest')).toBe('qwen3-8-flash')
  })

  test('a local model takes the PNYX model of the same name, with OpenCode prices', () => {
    const rows = localRows([local('ollama', 'qwen3.8-flash', { input: 0, output: 0, cache: 0 })], MODELS, {}, null)
    expect(rows).toEqual([
      {
        providerID: 'ollama',
        id: 'qwen3.8-flash',
        label: 'qwen3.8-flash',
        pnyx: { model_name: 'qwen/qwen3.8-flash', supplier_string: 'external_qwen3.8-flash', max_model_len: 1000000 },
        prices: { input: 0, output: 0, cache: 0 },
      },
    ])
  })

  test('a Claude model of the anthropic provider takes the row the saved map gives its family', () => {
    const map = proposeMap(MODELS, SCORES)!
    const [row] = localRows([local('anthropic', 'claude-opus-5-5')], MODELS, {}, map)
    expect(row!.pnyx).toEqual(map.opus!)
  })

  test('the models option names the PNYX model and sets prices, each one on its own', () => {
    const [row] = localRows(
      [local('lab', 'my-finetune', { input: 1, output: 2, cache: 0.1 })],
      MODELS,
      { 'lab/my-finetune': { model: 'deepseek/deepseek-v4.1-flash', output: 0 } },
      null,
    )
    expect(row!.pnyx.supplier_string).toBe('external_deepseek-v4.1-flash')
    expect(row!.prices).toEqual({ input: 1, output: 0, cache: 0.1 })
  })

  test('a name PNYX does not list, or a model with no match, declares nothing', () => {
    expect(localRows([local('lab', 'qwen3.8-flash')], MODELS, { 'lab/qwen3.8-flash': 'not-a-model' }, null)).toEqual([])
    expect(localRows([local('lab', 'my-finetune')], MODELS, {}, null)).toEqual([])
  })

  test("PNYX's router and Pocket nodes never stand for a local model", () => {
    expect(localRows([local('lab', 'pokt1node'), local('lab', 'pnyx_router')], MODELS, {}, null)).toEqual([])
  })
})

describe('the Pnyx-Local-Suppliers header', () => {
  test('prices go in their order and stop at the first one left out; 0 is free', () => {
    expect(priceSegments({ input: 3, output: 15, cache: 0.3 })).toBe(';3;15;0.3')
    expect(priceSegments({ input: 0, output: 0 })).toBe(';0;0')
    expect(priceSegments({ output: 15 })).toBe('')
    expect(priceSegments({})).toBe('')
  })

  test('each PNYX name once, with its length and prices', () => {
    const rows = localRows(
      [local('ollama', 'qwen3.8-flash', { input: 0, output: 0, cache: 0 }), local('lab', 'qwen3.8-flash')],
      MODELS,
      {},
      null,
    )
    expect(suppliersOf(rows)).toBe('qwen3.8-flash;1000000;0;0;0')
  })

  test("a tag names a model of the request's own provider first", () => {
    const rows = localRows([local('lab', 'qwen3.8-flash'), local('ollama', 'qwen3.8-flash')], MODELS, {}, null)
    expect(rowOfTag(rows, 'qwen3.8-flash', 'ollama')!.providerID).toBe('ollama')
    expect(rowOfTag(rows, 'qwen3.8-flash', 'anthropic')!.providerID).toBe('lab')
    expect(rowOfTag(rows, 'grok-4.5', 'lab')).toBeNull()
  })
})

describe('the PNYX path for a request', () => {
  test('one for each format PNYX takes, none for the rest', () => {
    expect(formatPathOf('https://api.anthropic.com/v1/messages')).toBe('/relay/text-generation/v1/messages')
    expect(formatPathOf('http://localhost:11434/v1/chat/completions')).toBe(
      '/relay/text-generation/v1/chat/completions',
    )
    expect(formatPathOf('https://api.openai.com/v1/responses?x=1')).toBe('/relay/text-generation/v1/responses')
    expect(formatPathOf('https://generativelanguage.googleapis.com/v1beta/models/x:streamGenerateContent')).toBeNull()
    expect(formatPathOf('not a url')).toBeNull()
  })
})

type Sent = { url: string; headers: Record<string, string>; body: Record<string, unknown> }

/** A fetch that answers `reply` (or throws it) and keeps what it was sent. */
function fakeFetch(reply: { status: number; body?: unknown; headers?: Record<string, string> } | Error) {
  const sent: Sent[] = []
  const fetch: Fetch = async (url, init) => {
    sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) })
    if (reply instanceof Error) throw reply
    const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {})
    return new Response(body, { status: reply.status, headers: reply.headers })
  }
  return { fetch, sent }
}

const ROWS: Row[] = localRows([local('ollama', 'qwen3.8-flash', { input: 0, output: 0, cache: 0 })], MODELS, {}, null)
const REQUEST = {
  path: '/relay/text-generation/v1/messages',
  body: {
    model: 'claude-opus-5-5',
    system: [{ type: 'text', text: 'You are OpenCode.' }],
    tools: [{ name: 'read', input_schema: {} }],
    messages: [{ role: 'user', content: 'my key is sk-ant-abcdefghijklmnopqrstuvwx and the token pnyx-token-123456' }],
    stream: true,
  },
  rows: ROWS,
  sessionID: 'ses_root',
}

describe('asking PNYX in remote mode', () => {
  test('a remote answer is handed back as it came, with its charge', async () => {
    const { fetch } = fakeFetch(remoteAnswer())
    const outcome = await askRemote(fetch, CONNECTION, REQUEST)
    expect(outcome.kind).toBe('remote')
    if (outcome.kind !== 'remote') return
    expect(outcome).toMatchObject({ traceId: 'trace-remote', cost: 0.004, balance: '24.95', supplier: 'gpt-x' })
    expect(await outcome.response.text()).toContain('fake answer from remote gpt-x')
  })

  test("only the PNYX token goes, the model becomes PNYX's router, secrets are redacted and tools stay", async () => {
    const { fetch, sent } = fakeFetch(remoteAnswer())
    await askRemote(fetch, CONNECTION, REQUEST)
    const [one] = sent
    expect(one!.url).toBe('http://pnyx.test/relay/text-generation/v1/messages')
    expect(one!.headers).toEqual({
      Authorization: 'Bearer pnyx-token-123456',
      'Content-Type': 'application/json',
      'Pnyx-Sidecar-Request': 'true',
      'Pnyx-Local-Suppliers': 'qwen3.8-flash;1000000;0;0;0',
      'x-claude-code-session-id': 'ses_root',
      'User-Agent': 'pnyx-opencode-mod/9 opencode/2',
    })
    expect(one!.body.model).toBe('PNYX/router')
    expect(one!.body.tools).toEqual(REQUEST.body.tools)
    expect(one!.body.system).toEqual(REQUEST.body.system)
    expect(one!.body.stream).toBe(true)
    expect(JSON.stringify(one!.body.messages)).toBe(
      JSON.stringify([{ role: 'user', content: 'my key is [redacted] and the token [redacted]' }]),
    )
  })

  test('with no local model, the header is left out, as Iris Sidecar does', async () => {
    const { fetch, sent } = fakeFetch(remoteAnswer())
    await askRemote(fetch, CONNECTION, { ...REQUEST, rows: [] })
    expect('Pnyx-Local-Suppliers' in sent[0]!.headers).toBe(false)
  })

  test('Pnyx-Local-Request true, in any case, is a local pick; no header is a remote answer', async () => {
    const local = await askRemote(fakeFetch(recommends('qwen3.8-flash', 't1')).fetch, CONNECTION, REQUEST)
    expect(local).toEqual({
      kind: 'local',
      relayed: { kind: 'recommended', traceId: 't1', tag: 'qwen3.8-flash', balance: '24.96' },
    })
    const upper = recommends('qwen3.8-flash', 't1')
    upper.headers = { ...upper.headers, 'Pnyx-Local-Request': 'TRUE' }
    expect((await askRemote(fakeFetch(upper).fetch, CONNECTION, REQUEST)).kind).toBe('local')
    const bare = remoteAnswer()
    delete bare.headers!['Pnyx-Local-Request']
    expect((await askRemote(fakeFetch(bare).fetch, CONNECTION, REQUEST)).kind).toBe('remote')
  })

  test('refusals and failures leave the request to its local model', async () => {
    const refused = await askRemote(
      fakeFetch({ status: 402, body: { message: 'insufficient balance' } }).fetch,
      CONNECTION,
      REQUEST,
    )
    expect(refused).toEqual({
      kind: 'local',
      relayed: { kind: 'stopped', message: 'insufficient balance', isFinal: false, status: 402 },
    })
    const broken = await askRemote(fakeFetch({ status: 500, body: 'oops' }).fetch, CONNECTION, REQUEST)
    expect(broken).toEqual({ kind: 'local', relayed: { kind: 'failed', message: 'HTTP 500: oops' } })
  })

  test('a network error never shows the token', async () => {
    const outcome = await askRemote(
      fakeFetch(new Error('connect failed for pnyx-token-123456')).fetch,
      CONNECTION,
      REQUEST,
    )
    expect(outcome).toEqual({ kind: 'local', relayed: { kind: 'failed', message: 'connect failed for [token]' } })
  })

  test('PNYX that does not start answering in time leaves the request local', async () => {
    const never: Fetch = (_url, init) =>
      new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
    const outcome = await askRemote(never, CONNECTION, { ...REQUEST, timeoutMs: 5 })
    expect(outcome).toEqual({ kind: 'local', relayed: { kind: 'failed', message: 'no answer within 0.005 s' } })
  })

  test('a request over 4 MB is not sent', async () => {
    const { fetch, sent } = fakeFetch(remoteAnswer())
    const huge = { ...REQUEST, body: { ...REQUEST.body, messages: [{ role: 'user', content: 'x'.repeat(4_200_000) }] } }
    expect(await askRemote(fetch, CONNECTION, huge)).toEqual({ kind: 'local', relayed: { kind: 'too-large' } })
    expect(sent).toEqual([])
  })
})

test("OpenCode gets PNYX's body and status, without PNYX's headers", async () => {
  const response = new Response('data: x\n\n', {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', 'Pnyx-Cost-Usd': '0.004', 'Set-Cookie': 'a=b' },
  })
  const handed = forOpenCode(response)
  expect(handed.status).toBe(200)
  expect([...handed.headers]).toEqual([['content-type', 'text/event-stream']])
  expect(await handed.text()).toBe('data: x\n\n')
})
