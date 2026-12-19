import { describe, expect, test } from 'bun:test'

import type { Connection } from '../src/http'
import { localRows } from '../src/map'
import type { LocalModel, Row } from '../src/map'
import { askRemote, formatPathOf, forOpenCode } from '../src/remote'
import type { Fetch } from '../src/remote'
import { MODELS } from './fixtures'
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
