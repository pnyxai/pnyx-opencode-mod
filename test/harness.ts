/**
 * A fake OpenCode for the server part: a clock that moves only when a test says so, an
 * in-memory PNYX with the stub's answers, storage, sessions and models. Nothing waits on
 * real time or the network, so every test runs the same way every time.
 */
import { createCore, SEEN_MS } from '../src/core'
import type { Clock, Emitted, Host } from '../src/core'
import type { Http } from '../src/http'
import type { LocalModel, ModelOption } from '../src/map'
import type { Fetch } from '../src/remote'
import type { Stored } from '../src/trace'
import { DEFAULT_ROUTES } from './gateway-stub'
import type { Received, Reply, Routes } from './gateway-stub'

export const TOKEN = 'fake-token-for-tests-123'

/** Lets every pending promise and timer callback of the fake world run. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve))
}

export class FakeClock implements Clock {
  /** Monotonic time: sleepers and timers wake on it, as setTimeout does. */
  t = 0
  /** What the system clock adds to `t`: a resync can move it back. */
  private wall = 1_800_000_000_000
  private sleepers: { at: number; resolve: () => void }[] = []
  private timers: { every: number; next: number; run: () => void; stopped: boolean }[] = []

  now = () => this.wall + this.t
  elapsed = () => this.t
  sleep = (ms: number) => new Promise<void>(resolve => this.sleepers.push({ at: this.t + Math.max(0, ms), resolve }))
  every = (ms: number, run: () => void) => {
    const timer = { every: ms, next: this.t + ms, run, stopped: false }
    this.timers.push(timer)
    return () => {
      timer.stopped = true
    }
  }

  /** Moves the system clock alone, as a resync does. */
  setWall(byMs: number): void {
    this.wall += byMs
  }

  /** Moves the clock `ms` forward, waking each sleeper and timer at its own time, in order. */
  async advance(ms: number): Promise<void> {
    const end = this.t + ms
    await flush()
    for (;;) {
      const live = this.timers.filter(timer => !timer.stopped)
      const next = Math.min(...this.sleepers.map(s => s.at), ...live.map(timer => timer.next))
      if (!(next <= end)) break
      this.t = Math.max(this.t, next)
      for (const sleeper of this.sleepers.filter(s => s.at <= this.t)) {
        this.sleepers.splice(this.sleepers.indexOf(sleeper), 1)
        sleeper.resolve()
      }
      for (const timer of live.filter(timer => timer.next <= this.t)) {
        timer.next += timer.every
        timer.run()
      }
      await flush()
    }
    this.t = end
    await flush()
  }
}

type Session = { parentID?: string; hasModel?: boolean; messages?: Stored[] }

export type World = {
  routes?: Partial<Routes>
  stored?: Record<string, unknown>
  /** null: reading it throws. */
  token?: string | null
  sessions?: Record<string, Session>
  project?: string
  /** The `url` of the plugin options. */
  url?: string
  /** The `remote` and `models` options, and the models OpenCode offers. */
  remote?: boolean
  models?: Record<string, ModelOption>
  /** Null: OpenCode fails to list them. */
  locals?: LocalModel[] | null
}

/** OpenCode's own Anthropic models, with its prices. */
export const LOCALS: LocalModel[] = [
  { providerID: 'anthropic', id: 'claude-haiku-5-5', name: 'Haiku 5.5', prices: { input: 1, output: 5, cache: 0.1 } },
  { providerID: 'anthropic', id: 'claude-opus-5-5', name: 'Opus 5.5', prices: { input: 5, output: 25, cache: 0.5 } },
  { providerID: 'ollama', id: 'qwen3.8-flash', name: 'Qwen 3.8 Flash', prices: {} },
]

export function fakeOpenCode(world: World = {}) {
  const clock = new FakeClock()
  const routes: Routes = { ...DEFAULT_ROUTES, ...world.routes }
  const received: Received[] = []
  const stored: Record<string, unknown> = structuredClone(world.stored ?? {})
  const emitted: Emitted[] = []
  const logs: string[] = []
  const sessions: Record<string, Session> = { ses_main: {}, ...world.sessions }

  const routeOf = (path: string): keyof Routes | null => {
    if (path.startsWith('/insights/models')) return 'models'
    if (path === '/healthz') return 'healthz'
    if (/^\/relay\/text-generation\/v1\/(messages|chat\/completions|responses)$/.test(path)) return 'relay'
    if (/^\/traces\/[^/]+\/update-usage$/.test(path)) return 'traces'
    if (path === '/consumption/budget') return 'budget'
    return null
  }

  const http: Http = async (url, { method, headers, body }) => {
    const { pathname, search } = new URL(url)
    received.push({ method, path: `${pathname}${search}`, headers: lower(headers), body: body ?? '' })
    const route = routeOf(pathname)
    if (!route) return { status: 404, headers: {}, text: '{}' }
    const reply: Reply & { error?: Error } = routes[route]
    if (reply instanceof Error) throw reply
    if (reply.then) routes[route] = reply.then
    if (reply.delayMs) await clock.sleep(reply.delayMs)
    // A failure that comes after the wait, as a connection dropped half way.
    if (reply.error) throw reply.error
    return {
      status: reply.status,
      headers: lower(reply.headers ?? {}),
      text: typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {}),
    }
  }

  /** The remote-mode fetch: the same routes, answered as a `Response` whose body can stream. */
  const fetch: Fetch = async (url, init) => {
    const { pathname, search } = new URL(url)
    const headers = lower(init.headers as Record<string, string>)
    received.push({
      method: init.method ?? 'GET',
      path: `${pathname}${search}`,
      headers,
      body: String(init.body ?? ''),
    })
    const route = routeOf(pathname)
    if (!route) return new Response('{}', { status: 404 })
    const reply: Reply & { error?: Error } = routes[route]
    if (reply instanceof Error) throw reply
    if (reply.then) routes[route] = reply.then
    if (reply.delayMs) {
      // Waits on the fake clock, and gives up as a real fetch does when the mod stops waiting.
      await new Promise<void>((resolve, reject) => {
        void clock.sleep(reply.delayMs!).then(resolve)
        init.signal?.addEventListener('abort', () => reject(new Error('The operation was aborted.')))
      })
    }
    if (reply.error) throw reply.error
    const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {})
    return new Response(body, {
      status: reply.status,
      headers: { 'Content-Type': 'application/json', ...reply.headers },
    })
  }

  const host: Host = {
    http,
    fetch,
    token: async () => {
      if (world.token === null) throw new Error('credential store failed')
      return world.token ?? TOKEN
    },
    locals: async () => {
      if (world.locals === null) throw new Error('provider catalog failed')
      return world.locals ?? LOCALS
    },
    clock,
    storage: {
      get: async key => structuredClone(stored[key]),
      set: async (key, value) => void (stored[key] = structuredClone(value)),
      remove: async key => void delete stored[key],
    },
    conversation: async id => sessions[id]?.messages ?? [{ type: 'user', text: 'What colour is a ripe banana?' }],
    session: async id => ({ parentID: sessions[id]?.parentID ?? null, hasModel: sessions[id]?.hasModel ?? false }),
    project: world.project ?? '/home/me/my-app',
    emit: event => void emitted.push(event),
    log: message => void logs.push(message),
    versions: { plugin: '9.9.9', opencode: '2.6.4' },
  }

  const core = createCore(host, { url: world.url, remote: world.remote, models: world.models })
  return {
    core,
    host,
    clock,
    routes,
    received,
    stored,
    emitted,
    logs,
    sessions,
    relays: () => received.filter(one => one.path.startsWith('/relay/text-generation/')),
    usages: () => received.filter(one => one.path.endsWith('/update-usage')),
    asks: () => emitted.filter((one): one is Extract<Emitted, { type: 'ask' }> => one.type === 'ask'),
    notices: () => emitted.filter(one => one.type === 'notice').map(one => (one as { text: string }).text),
    /** The band's last decision for `sessionID`. */
    last: (sessionID = 'ses_main') => core.snapshot(sessionID).lastRequest?.text,
  }
}

const lower = (headers: Record<string, string>) =>
  Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))

export type Fake = ReturnType<typeof fakeOpenCode>

/** Runs a `primary` resolve to its end, moving the clock as it waits; resolves to the model it went on with. */
export async function resolveOn(
  fake: Fake,
  { sessionID = 'ses_main', model = 'claude-opus-5-5', providerID = 'anthropic', first = true, waitMs = SEEN_MS } = {},
) {
  fake.core.step(sessionID, first)
  const resolved = fake.core.resolve({ sessionID, kind: 'primary', model: { providerID, id: model } })
  await fake.clock.advance(waitMs)
  return resolved
}
