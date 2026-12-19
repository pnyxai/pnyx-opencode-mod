import { afterAll, beforeAll, expect, test } from 'bun:test'

import { fetchHttp } from '../src/http'
import { proposeMap } from '../src/map'
import { buildPayload, contextTokensOf, relay, reportUsage } from '../src/trace'
import type { Declared, Relayed, Stored } from '../src/trace'
import { FAMILIES } from '../src/map'
import { MODELS, SCORES } from './fixtures'
import { recommends, startGateway } from './gateway-stub'
import type { Gateway, Reply } from './gateway-stub'

const TOKEN = 'fake-token-for-tests-123'
const MAP = proposeMap(MODELS, SCORES)!
const ROWS: Declared[] = FAMILIES.flatMap(family => (MAP[family] ? [{ family, model: MAP[family]! }] : []))

let gateway: Gateway
beforeAll(() => (gateway = startGateway()))
afterAll(() => gateway.stop())

const connection = () => ({ url: gateway.url, token: TOKEN, agent: 'pnyx-opencode-mod/9.9.9 opencode/2.6.4' })

const lastBody = () => JSON.parse(gateway.received.at(-1)!.body)

test('a stored conversation goes out as Anthropic messages, with tool calls and their results', () => {
  const messages: Stored[] = [
    { type: 'user', text: 'List the files', files: [{ name: 'notes.md' }] },
    {
      type: 'assistant',
      content: [
        { type: 'reasoning', text: 'I should run ls' },
        { type: 'text', text: 'Listing.' },
        {
          type: 'tool',
          id: 'call_1',
          name: 'shell',
          state: { status: 'completed', input: { command: 'ls' }, content: [{ type: 'text', text: 'a.ts\nb.ts' }] },
        },
      ],
    },
    { type: 'synthetic', text: '<background-result kind="subagent">done</background-result>' },
  ]
  expect(JSON.parse(buildPayload(messages, []))).toEqual({
    model: 'PNYX/router',
    messages: [
      { role: 'user', content: 'List the files\nAttached file: notes.md' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Listing.' },
          { type: 'tool_use', id: 'call_1', name: 'shell', input: { command: 'ls' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'a.ts\nb.ts' }] },
      { role: 'user', content: '<background-result kind="subagent">done</background-result>' },
    ],
  })
})

test("OpenCode's own notices and empty messages stay out", () => {
  const messages: Stored[] = [
    { type: 'system', text: 'The date is now 2026-12-19.' },
    { type: 'agent-switched' },
    { type: 'model-switched' },
    { type: 'location-switched' },
    { type: 'idle' },
    { type: 'user', text: '' },
    { type: 'compaction', status: 'running', summary: '' },
    { type: 'shell', command: 'sleep 9', metadata: { background: true } },
    { type: 'user', text: 'Hi' },
  ]
  expect(JSON.parse(buildPayload(messages, [])).messages).toEqual([{ role: 'user', content: 'Hi' }])
})

test('a shell command the user ran, a skill and a finished compaction go as the model sees them', () => {
  const messages: Stored[] = [
    { type: 'shell', command: 'git status', output: { output: 'clean' } },
    { type: 'skill', text: 'Skill: review' },
    { type: 'compaction', status: 'completed', summary: 'We fixed the parser.' },
  ]
  expect(JSON.parse(buildPayload(messages, [])).messages).toEqual([
    {
      role: 'user',
      content: 'The following shell command was executed by the user:\n\nCommand:\ngit status\n\nOutput:\nclean',
    },
    { role: 'user', content: 'Skill: review' },
    { role: 'user', content: 'We fixed the parser.' },
  ])
})

test('a failed tool goes with its error marked', () => {
  const messages: Stored[] = [
    {
      type: 'assistant',
      content: [
        {
          type: 'tool',
          id: 'c',
          name: 'read',
          state: { status: 'error', input: {}, content: [{ type: 'text', text: 'no such file' }] },
        },
      ],
    },
  ]
  expect(JSON.parse(buildPayload(messages, [])).messages[1]).toEqual({
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'c', content: 'no such file', is_error: true }],
  })
})

test('secrets and the PNYX token are redacted everywhere, tool inputs included', () => {
  const messages: Stored[] = [
    { type: 'user', text: `my token is ${TOKEN} and PASSWORD=hunter2hunter2` },
    {
      type: 'assistant',
      content: [
        {
          type: 'tool',
          id: 'c',
          name: 'shell',
          state: { status: 'running', input: { command: `curl -H "Authorization: Bearer ${TOKEN}"` } },
        },
      ],
    },
  ]
  const body = buildPayload(messages, [TOKEN])
  expect(body).not.toContain(TOKEN)
  expect(body).not.toContain('hunter2')
  expect(body).toContain('[redacted]')
})

test("the context length is the last answer's input, cache included", () => {
  expect(contextTokensOf([{ type: 'user', text: 'hi' }])).toBe(0)
  expect(
    contextTokensOf([
      { type: 'assistant', content: [], tokens: { input: 10, output: 5, cache: { read: 100_000, write: 1 } } },
      { type: 'user', text: 'again' },
    ]),
  ).toBe(100_011)
})

test('a relay declares the rows, priced at their Claude model, and names the session', async () => {
  gateway.routes.relay = recommends('grok-4.5', 'trace-9')
  const relayed = await relay(fetchHttp, connection(), ROWS, [{ type: 'user', text: 'hi' }], 'ses_1')
  expect(relayed).toEqual({ kind: 'recommended', traceId: 'trace-9', tag: 'grok-4.5', balance: '24.96' })

  const { headers, path, method } = gateway.received.at(-1)!
  expect([method, path]).toEqual(['POST', '/relay/text-generation/v1/messages'])
  expect(headers['authorization']).toBe(`Bearer ${TOKEN}`)
  expect(headers['pnyx-sidecar-request']).toBe('true')
  expect(headers['user-agent']).toBe('pnyx-opencode-mod/9.9.9 opencode/2.6.4')
  expect(headers['x-claude-code-session-id']).toBe('ses_1')
  expect(headers['pnyx-supplier-allow']).toBe(
    ROWS.map(row => row.model.supplier_string.replace('external_', '')).join(','),
  )
  expect(headers['pnyx-local-suppliers']!.split(',')[0]).toBe(
    `${ROWS[0]!.model.supplier_string.replace('external_', '')};${ROWS[0]!.model.max_model_len};0.1;0.5;0.01`,
  )
  expect(lastBody().model).toBe('PNYX/router')
})

test('a long context prices Haiku at its higher range', async () => {
  gateway.routes.relay = recommends('grok-4.5')
  const long: Stored[] = [
    { type: 'assistant', content: [], tokens: { input: 150_000, output: 1, cache: { read: 0, write: 0 } } },
  ]
  await relay(fetchHttp, connection(), ROWS, long, 'ses_1')
  expect(gateway.received.at(-1)!.headers['pnyx-local-suppliers']!.split(',')[0]).toEndWith(';0.5;2.5;0.05')
})

const answers: [string, Reply, Relayed][] = [
  [
    'a 200 that ran another model stops for good',
    { status: 200, headers: { 'Pnyx-Trace-Router': 't' } },
    { kind: 'stopped', message: 'PNYX ran another model and charged for it', isFinal: true },
  ],
  [
    'a 200 with no trace id fails',
    { status: 200, headers: { 'Pnyx-Local-Request': 'true' } },
    { kind: 'failed', message: 'PNYX sent no trace id' },
  ],
  [
    'a 401 stops until PNYX answers again',
    { status: 401, body: { message: 'token expired' } },
    { kind: 'stopped', message: 'token expired', isFinal: false, status: 401 },
  ],
  [
    'a 402 stops until PNYX answers again',
    { status: 402, body: { message: 'insufficient budget' } },
    { kind: 'stopped', message: 'insufficient budget', isFinal: false, status: 402 },
  ],
  [
    'a 403 stops for good',
    { status: 403, body: { message: 'forbidden' } },
    { kind: 'stopped', message: 'forbidden', isFinal: true },
  ],
  [
    '"Service not configured" stops for good',
    { status: 500, body: { message: 'Service not configured' } },
    { kind: 'stopped', message: 'Service not configured', isFinal: true },
  ],
  [
    'a 429 says how long to wait',
    { status: 429, headers: { 'Retry-After': '120' } },
    { kind: 'rate-limited', ms: 120_000 },
  ],
  ['a 429 with no Retry-After waits a minute', { status: 429 }, { kind: 'rate-limited', ms: 60_000 }],
  [
    'any other status fails',
    { status: 503, body: { message: 'no model left' } },
    { kind: 'failed', message: 'HTTP 503: no model left' },
  ],
]

for (const [name, reply, expected] of answers) {
  test(name, async () => {
    gateway.routes.relay = reply
    expect(await relay(fetchHttp, connection(), ROWS, [{ type: 'user', text: 'hi' }], 's')).toEqual(expected)
  })
}

test('a body over 4 MiB is not sent', async () => {
  const before = gateway.received.length
  const huge: Stored[] = [{ type: 'user', text: 'x'.repeat(4 * 1024 * 1024 + 1) }]
  expect(await relay(fetchHttp, connection(), ROWS, huge, 's')).toEqual({ kind: 'too-large' })
  expect(gateway.received.length).toBe(before)
})

test('a PNYX that cannot be reached fails without the token in the reason', async () => {
  const relayed = await relay(
    fetchHttp,
    { url: 'http://127.0.0.1:1', token: TOKEN },
    ROWS,
    [{ type: 'user', text: 'hi' }],
    's',
  )
  expect(relayed.kind).toBe('failed')
  expect(JSON.stringify(relayed)).not.toContain(TOKEN)
})

test('usage is reported as PNYX maps Anthropic usage', async () => {
  gateway.routes.traces = { status: 200 }
  const tokens = { input: 10, output: 5, cache: { read: 200, write: 30 } }
  expect(await reportUsage(fetchHttp, connection(), 'trace 1', { tokens, firstTokenMs: 120, totalMs: 900 })).toBeNull()
  const { path, headers } = gateway.received.at(-1)!
  expect(path).toBe('/traces/trace%201/update-usage')
  expect(headers['pnyx-sidecar-request']).toBe('true')
  expect(lastBody()).toEqual({
    prompt_tokens: 240,
    completion_tokens: 5,
    cached_tokens: 200,
    cache_creation_tokens: 30,
    time_to_first_token_ms: 120,
    total_generation_time_ms: 900,
    status_code: 200,
  })
})

test('usage with no tokens sends -1 and no status', async () => {
  await reportUsage(fetchHttp, connection(), 't', { tokens: null, firstTokenMs: -1, totalMs: 50 })
  expect(lastBody()).toEqual({
    prompt_tokens: -1,
    completion_tokens: -1,
    cached_tokens: -1,
    cache_creation_tokens: -1,
    time_to_first_token_ms: -1,
    total_generation_time_ms: 50,
  })
})

test('a usage update answered 429 says how long to wait, and other statuses why', async () => {
  gateway.routes.traces = { status: 429, headers: { 'Retry-After': '30' } }
  expect(await reportUsage(fetchHttp, connection(), 't', { tokens: null, firstTokenMs: -1, totalMs: 1 })).toEqual({
    retryMs: 30_000,
  })
  gateway.routes.traces = { status: 404, body: { message: 'trace not found' } }
  expect(await reportUsage(fetchHttp, connection(), 't', { tokens: null, firstTokenMs: -1, totalMs: 1 })).toBe(
    'HTTP 404: trace not found',
  )
})
