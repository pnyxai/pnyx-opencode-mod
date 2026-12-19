/**
 * A local PNYX gateway for tests and the end-to-end script: it answers every endpoint the
 * mod calls, as PNYX answered on 2026-12-17 and 2026-12-18 (`fixtures.ts`), keeps what it
 * received, and can be told to answer otherwise. It never forwards anything.
 */
import { LEADERBOARD, MODELS } from './fixtures'

export type Reply = { status: number; body?: unknown; headers?: Record<string, string>; delayMs?: number }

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
  if (path === '/relay/text-generation/v1/messages') return 'relay'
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
