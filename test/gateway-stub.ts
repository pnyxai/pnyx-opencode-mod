/**
 * A local PNYX gateway for tests and the end-to-end script: it answers every endpoint the
 * mod calls, as PNYX answered on 2026-12-17 and 2026-12-18 (`fixtures.ts`), keeps what it
 * received, and can be told to answer otherwise. It never forwards anything.
 */
import { LEADERBOARD, MODELS } from './fixtures'

/** `then`: the route's answer from the next request on, once this one was given. */
export type Reply = {
  status: number
  body?: unknown
  headers?: Record<string, string>
  delayMs?: number
  then?: Reply
}

export type Received = { method: string; path: string; headers: Record<string, string>; body: string }

export type Routes = {
  models: Reply
  leaderboard: Reply
  healthz: Reply
  relay: Reply
  traces: Reply
  budget: Reply
}

/** A recommendation, as PNYX sends it: a local request, its trace id, and the body repeated with the pick. */
export const recommends = (tag: string, traceId = 'trace1'): Reply => ({
  status: 200,
  body: { messages: [], model: 'local', relay_data: { model_tag: tag } },
  headers: {
    'Pnyx-Local-Request': 'true',
    'Pnyx-Trace-Router': traceId,
    'Pnyx-Cost-Usd': '0.0001',
    'Pnyx-Budget-Total-Usd': '24.96',
  },
})

/** One server-sent event of the Anthropic Messages stream. */
const event = (type: string, data: Record<string, unknown>) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`

/**
 * A remote model's answer, as PNYX streams it back in the request's own format (here the
 * Anthropic Messages stream), with `Pnyx-Local-Request: false` and the charge. `tool` makes
 * the remote model call that tool instead of answering in text.
 */
export function remoteAnswer({
  text = 'fake answer from remote gpt-x',
  model = 'gpt-x',
  cost = '0.004',
  traceId = 'trace-remote',
  tool,
}: {
  text?: string
  model?: string
  cost?: string
  traceId?: string
  tool?: { name: string; input: unknown }
} = {}): Reply {
  const block = tool
    ? [
        event('content_block_start', {
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_remote', name: tool.name, input: {} },
        }),
        event('content_block_delta', {
          index: 0,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) },
        }),
      ]
    : [
        event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
        event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }),
      ]
  return {
    status: 200,
    body: [
      event('message_start', {
        message: {
          id: 'msg_remote',
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 30, output_tokens: 1 },
        },
      }),
      ...block,
      event('content_block_stop', { index: 0 }),
      event('message_delta', {
        delta: { stop_reason: tool ? 'tool_use' : 'end_turn' },
        usage: { output_tokens: 9 },
      }),
      event('message_stop', {}),
    ].join(''),
    headers: {
      'Content-Type': 'text/event-stream',
      'Pnyx-Local-Request': 'false',
      'Pnyx-Trace-Router': traceId,
      'Pnyx-Trace-Supplier': model,
      'Pnyx-Cost-Usd': cost,
      'Pnyx-Budget-Total-Usd': '24.95',
    },
  }
}

export const DEFAULT_ROUTES: Routes = {
  models: { status: 200, body: MODELS, headers: { 'Pnyx-Budget-Total-Usd': '24.96' } },
  leaderboard: { status: 200, body: LEADERBOARD },
  healthz: { status: 200, body: { status: 'ok' } },
  relay: recommends('deepseek-v4.1-flash'),
  traces: { status: 200, body: { ok: true } },
  budget: {
    status: 200,
    body: { data: { budget: { total_usd: 12.4, plan_balance_usd: 10, credit_balance_usd: 2.4 } } },
  },
}

const routeOf = (path: string): keyof Routes | null => {
  if (path.startsWith('/insights/models')) return 'models'
  if (path.startsWith('/insights/leaderboard')) return 'leaderboard'
  if (path === '/healthz') return 'healthz'
  if (/^\/relay\/text-generation\/v1\/(messages|chat\/completions|responses)$/.test(path)) return 'relay'
  if (/^\/traces\/[^/]+\/update-usage$/.test(path)) return 'traces'
  if (path === '/consumption/budget') return 'budget'
  return null
}

export type Gateway = {
  url: string
  received: Received[]
  routes: Routes
  stop: () => Promise<void>
}

/** Starts the stub on `127.0.0.1` on a free port. */
export function startGateway(routes: Partial<Routes> = {}, port = 0): Gateway {
  const received: Received[] = []
  const current: Routes = { ...DEFAULT_ROUTES, ...routes }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    async fetch(request) {
      const url = new URL(request.url)
      const path = `${url.pathname}${url.search}`
      received.push({
        method: request.method,
        path,
        headers: Object.fromEntries(request.headers),
        body: await request.text(),
      })
      const route = routeOf(url.pathname)
      if (!route) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 })
      const reply = current[route]
      if (reply.then) current[route] = reply.then
      if (reply.delayMs) await Bun.sleep(reply.delayMs)
      const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {})
      return new Response(body, {
        status: reply.status,
        headers: { 'Content-Type': 'application/json', ...reply.headers },
      })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}`,
    received,
    routes: current,
    stop: () => server.stop(true),
  }
}

if (import.meta.main) {
  const port = Number(process.argv[2] ?? 0)
  const tag = process.argv[3]
  const gateway = startGateway(tag ? { relay: recommends(tag) } : {}, port)
  console.log(`gateway stub on ${gateway.url}`)
  // Each request goes to stdout, so a script can read what PNYX would have received.
  setInterval(() => {
    while (gateway.received.length > 0) console.log(JSON.stringify(gateway.received.shift()))
  }, 100)
}
