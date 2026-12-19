import { Plugin } from '@opencode/plugin'

import pkg from '../package.json' with { type: 'json' }
import { createCore } from './core'
import type { Clock, Emitted, Host } from './core'
import { fetchHttp } from './http'
import { Pnyx } from './rpc'
import type { Stored, Tokens } from './trace'
import type { ModelMap } from './types'

const STEP_EVENTS = [
  'session.created',
  'session.step.started',
  'session.step.first-token',
  'session.step.ended',
  'session.step.failed',
] as const

const realClock: Clock = {
  now: () => Date.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms))),
  every: (ms, run) => {
    const timer = setInterval(run, ms)
    return () => clearInterval(timer)
  },
}

/**
 * The token never sits in a config file as is: `options.token` is meant for
 * `{env:PNYX_TOKEN}` or `{file:…}`, and without it the environment is read.
 */
function tokenOf(options: Readonly<Record<string, unknown>>): string {
  const option = typeof options.token === 'string' ? options.token.trim() : ''
  return option || (process.env.PNYX_TOKEN ?? '').trim()
}

export default Plugin.define({
  id: 'pnyx',
  async setup(ctx) {
    let emit: (event: Emitted) => void = () => {}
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
      models: async providerID =>
        (await ctx.model.list()).data
          .filter(model => model.providerID === providerID && model.enabled)
          .map(model => String(model.id)),
      project: ctx.location.project.directory,
      emit: event => emit(event),
      log: message => console.error(`[pnyx] ${message}`),
      versions: { plugin: pkg.version, opencode: ctx.app.version },
    }
    const url = typeof ctx.options.url === 'string' ? ctx.options.url : undefined
    const core = createCore(host, tokenOf(ctx.options), { url })

    const rpc = await ctx.rpc.register(Pnyx, {
      state: async input => core.snapshot(((input as { sessionID?: string }).sessionID ?? null) || null),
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
    await ctx.session.hook('experimental.model.resolve', async event => {
      const model = await core.resolve({ sessionID: event.sessionID, kind: event.kind, model: event.model })
      if (model.id !== event.model.id) event.model = { ...event.model, id: model.id as never }
    })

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
              (data.model as { id: string }).id,
              data.started as number,
            )
            break
          case 'session.step.first-token':
            core.firstToken(data.assistantMessageID, at)
            break
          case 'session.step.ended':
            void core.stepEnded(data.assistantMessageID, data.tokens as Tokens, at, true)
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
