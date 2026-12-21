import { Model, Plugin } from '@opencode/plugin'

import pkg from '../package.json' with { type: 'json' }
import { createCore, PROVIDER_ID } from './core'
import type { Clock, Emitted, Host } from './core'
import { fetchHttp } from './http'
import type { LocalModel, ModelOption, Prices } from './map'
import { Pnyx } from './rpc'
import type { Stored, Tokens } from './trace'
import type { ModelMap, RouterModel } from './types'

const STEP_EVENTS = [
  'session.created',
  'session.step.started',
  'session.step.first-token',
  'session.step.ended',
  'session.step.failed',
] as const

const realClock: Clock = {
  now: () => Date.now(),
  elapsed: () => performance.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms))),
  every: (ms, run) => {
    const timer = setInterval(run, ms)
    return () => clearInterval(timer)
  },
}

/** The integration `opencode auth login pnyx` stores the token for, read on each call. */
const INTEGRATION = 'pnyx'

/**
 * The token `opencode auth login pnyx` stored, else PNYX_TOKEN, as OpenCode picks them; else
 * `options.token`, meant for `{env:…}` or `{file:…}`, never the token as is.
 */
async function tokenOf(ctx: Plugin.Context): Promise<string> {
  const active = await ctx.integration.connection.active(INTEGRATION)
  const value = active && (await ctx.integration.connection.resolve(active))
  if (value?.type === 'key' && value.key.trim()) return value.key
  return typeof ctx.options.token === 'string' ? ctx.options.token : ''
}

/** `options.models`: only entries keyed `provider/model` with a model name, prices, or both. */
function modelsOf(options: Readonly<Record<string, unknown>>): Record<string, ModelOption> {
  const given = options.models
  if (!given || typeof given !== 'object') return {}
  return Object.fromEntries(
    Object.entries(given as Record<string, unknown>).flatMap(([key, value]): [string, ModelOption][] => {
      if (!key.includes('/')) return []
      if (typeof value === 'string') return [[key, value]]
      if (!value || typeof value !== 'object') return []
      const { model, input, output, cache } = value as Record<string, unknown>
      const number = (one: unknown) => (typeof one === 'number' && Number.isFinite(one) && one >= 0 ? one : undefined)
      const option = {
        ...(typeof model === 'string' && { model }),
        ...(number(input) !== undefined && { input: number(input) }),
        ...(number(output) !== undefined && { output: number(output) }),
        ...(number(cache) !== undefined && { cache: number(cache) }),
      }
      return Object.keys(option).length > 0 ? [[key, option]] : []
    }),
  )
}

/**
 * PNYX as an OpenCode provider: the models PNYX routes for the token, sent to PNYX with the token
 * `opencode auth login pnyx` stored (`integrationID`). A provider of that id in the user's config
 * is theirs: it is left as it is.
 */
async function offerProvider(ctx: Plugin.Context, log: (message: string) => void) {
  let offered: { models: readonly RouterModel[]; url: string } = { models: [], url: '' }
  let isTheirs = false
  await ctx.provider.transform(editor => {
    isTheirs = editor.get(PROVIDER_ID) !== undefined
    if (isTheirs || offered.models.length === 0) return
    editor.add({
      info: {
        id: PROVIDER_ID as never,
        name: 'PNYX',
        integrationID: INTEGRATION as never,
        activation: 'enabled',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: `${offered.url}/relay/text-generation/v1` },
      },
      models: offered.models.map(({ id, maxModelLen }) => {
        const model = Model.Info.default(PROVIDER_ID as never, id as never)
        // Text only: which routed models take images is PNYX's to know, not OpenCode's.
        const capabilities = { ...model.capabilities, input: ['text'] }
        return { ...model, capabilities, limit: maxModelLen ? { ...model.limit, context: maxModelLen } : model.limit }
      }),
    })
  })
  return (models: RouterModel[], url: string) => {
    offered = { models, url }
    void ctx.provider.reload().then(
      () => isTheirs && log(`a provider "${PROVIDER_ID}" in the config is kept: PNYX's own models are not added`),
      error => log(`PNYX's models not offered: ${error}`),
    )
  }
}

/** OpenCode's base prices for a model: those with no context tier, as opposed to a price for long contexts. */
function pricesOf(
  cost: readonly { tier?: unknown; input: number; output: number; cache: { read: number } }[] | undefined,
): Prices {
  const base = cost?.find(one => one.tier === undefined) ?? cost?.[0]
  return base ? { input: Number(base.input), output: Number(base.output), cache: Number(base.cache.read) } : {}
}

export default Plugin.define({
  id: 'pnyx',
  async setup(ctx) {
    let emit: (event: Emitted) => void = () => {}
    const log = (message: string) => console.error(`[pnyx] ${message}`)
    const routerModels = await offerProvider(ctx, log)
    const host: Host = {
      http: fetchHttp,
      clock: realClock,
      storage: {
        get: key => ctx.storage.get(key),
        set: (key, value) => ctx.storage.set(key, value as never),
        remove: key => ctx.storage.remove(key),
      },
      conversation: async sessionID =>
        (await ctx.session.context({ sessionID: sessionID as never })) as unknown as Stored[],
      session: async sessionID => {
        const info = (await ctx.session.get({ sessionID: sessionID as never })) as {
          parentID?: string
          model?: unknown
        }
        return { parentID: info.parentID ?? null, hasModel: info.model !== undefined }
      },
      project: ctx.location.project.directory,
      emit: event => emit(event),
      log,
      versions: { plugin: pkg.version, opencode: ctx.app.version },
      fetch: (url, init) => fetch(url, init),
      token: () => tokenOf(ctx),
      routerModels,
      locals: async () =>
        (await ctx.model.list()).data
          .filter(model => model.enabled)
          .map(
            (model): LocalModel => ({
              providerID: String(model.providerID),
              id: String(model.id),
              name: String(model.name ?? model.id),
              prices: pricesOf(model.cost as never),
            }),
          ),
    }
    const url = typeof ctx.options.url === 'string' ? ctx.options.url : undefined
    const remote = ctx.options.remote === true
    await ctx.integration.transform(editor => {
      editor.update(INTEGRATION, integration => void (integration.name = 'PNYX'))
      editor.method.update({ integrationID: INTEGRATION, method: { type: 'key', label: 'PNYX API key' } })
      editor.method.update({ integrationID: INTEGRATION, method: { type: 'env', names: ['PNYX_TOKEN'] } })
    })
    const core = createCore(host, { url, remote, models: modelsOf(ctx.options) })

    const rpc = await ctx.rpc.register(Pnyx, {
      state: async input => {
        await core.refreshLocals()
        return core.snapshot(((input as { sessionID?: string }).sessionID ?? null) || null)
      },
      command: async input => {
        const { sessionID = '', args = '' } = input as { sessionID?: string; args?: string }
        return { text: await core.command(sessionID, args) }
      },
      setUrl: async input => ({ error: await core.setUrl((input as { url: string }).url) }),
      saveMap: async input => ({ error: await core.saveMap((input as { map: ModelMap }).map) }),
      setMode: async input => ({ text: await core.setBehavior((input as { mode: string }).mode) }),
      keepChanges: async () => (await core.keepChanges(), {}),
      notNow: async () => (core.notNow(), {}),
      seen: async input => (core.seen((input as { id: string }).id), {}),
      answer: async input => {
        const { id, pressed } = input as { id: string; pressed: 'yes' | 'no' }
        core.press(id, pressed)
        return {}
      },
    })
    emit = ({ type, ...data }) => void rpc.events.emit(type as never, data as never).catch(() => {})

    await ctx.session.hook('experimental.step', event => core.step(event.sessionID, event.first))
    await ctx.session.hook('retry', event => {
      event.decision = core.retry(
        event.sessionID,
        event.model,
        event.error as { type?: string; retryAfterMs?: number },
        event.decision,
      )
    })
    await ctx.session.hook('experimental.model.resolve', async event => {
      const model = await core.resolve({ sessionID: event.sessionID, kind: event.kind, model: event.model })
      if (model.id !== event.model.id) event.model = { ...event.model, id: model.id as never }
    })

    // A request to one of PNYX's own models: what PNYX ran and charged.
    await ctx.session.hook(
      'http.response',
      event =>
        // Not awaited: the answer streams to OpenCode while the band catches up.
        void core
          .routed({
            sessionID: event.sessionID,
            kind: event.kind,
            model: event.model,
            status: event.response.status,
            headers: Object.fromEntries(event.response.headers),
          })
          .catch(error => host.log(`routed answer not read: ${error}`)),
      { providerID: PROVIDER_ID },
    )

    // Remote mode: OpenCode's request goes to PNYX first; a remote answer stands in for the provider's.
    if (remote) {
      await ctx.session.hook('http.request', async event => {
        // Whatever goes wrong here, the request goes on to its provider.
        try {
          const response = await core.request({
            sessionID: event.sessionID,
            kind: event.kind,
            model: event.model,
            url: event.request.url,
            body: await event.request.clone().text(),
          })
          if (response) event.response = response
        } catch (error) {
          host.log(`remote request failed: ${error}`)
        }
      })
    }

    const controller = new AbortController()
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: [...STEP_EVENTS], signal: controller.signal })) {
        const data = event.data as Record<string, unknown> & { sessionID: string; assistantMessageID: string }
        const at = (event as { created?: number }).created ?? Date.now()
        switch (event.type) {
          case 'session.created':
            if ((data.location as { directory?: string } | undefined)?.directory !== ctx.location.directory) break
            void core.sessionCreated(data.sessionID, (data.parentID as string | undefined) ?? null)
            break
          case 'session.step.started':
            core.stepStarted(
              data.sessionID,
              data.assistantMessageID,
              data.model as { providerID: string; id: string },
              data.started as number,
            )
            break
          case 'session.step.first-token':
            core.firstToken(data.assistantMessageID, at)
            break
          case 'session.step.ended':
            void core.stepEnded(data.assistantMessageID, data.tokens as Tokens, at, true, data.cost as number)
            break
          case 'session.step.failed':
            void core.stepEnded(data.assistantMessageID, (data.tokens as Tokens | undefined) ?? null, at, false)
            break
        }
      }
    })().catch(error => host.log(`events stopped: ${error}`))

    // Not awaited: OpenCode never waits for PNYX.
    void core.start().catch(error => host.log(`setup check failed: ${error}`))

    return async () => {
      controller.abort()
      core.stop()
      await rpc.dispose()
    }
  },
})
