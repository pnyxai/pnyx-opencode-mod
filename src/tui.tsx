/** @jsxImportSource @opentui/solid */
import { Plugin } from '@opencode/plugin/tui'
import { TextAttributes } from '@opentui/core'
import { createSignal, For, Show } from 'solid-js'
import { createStore } from 'solid-js/store'

import { firstLine, mappingOf, MODE_OPTIONS, proposalText, rowOptions, secondLine, typedOf } from './band'
import type { Color, Piece } from './band'
import type { Snapshot } from './core'
import { toMapped } from './map'
import { Pnyx } from './rpc'
import type { ModelMap } from './types'

/** PNYX's violet, from its logo, and a lighter one for a command to type. */
const BRAND = '#7209B7'
const COLORS: Record<Color, string> = {
  green: '#4ADE80',
  yellow: '#EAB308',
  red: '#EF4444',
  brand: 'white',
  command: '#C77DFF',
  observe: '#0EA5E9',
  ask: '#EAB308',
  switch: '#D946EF',
}
const MODELS_CATEGORY = 'Models: which PNYX model stands for each of yours?'
/** What the server answers in words, or why it did not save. */
type Said = { text: string }
type Saved = { error: string | null }

/** How often the band's "… ago" moves on, and its countdown while a question is open. */
const TICK_MS = 1_000

function Pieces(props: { pieces: Piece[]; muted: string }) {
  return (
    <text wrapMode="none">
      <For each={props.pieces}>
        {piece => (
          <span
            style={{
              fg: piece.dim ? props.muted : piece.color ? COLORS[piece.color] : undefined,
              bg: piece.color === 'brand' ? BRAND : undefined,
              attributes: piece.bold ? TextAttributes.BOLD : 0,
            }}
          >
            {piece.text}
          </span>
        )}
      </For>
    </text>
  )
}

export default Plugin.define({
  id: 'pnyx.tui',
  async setup(context) {
    const location = context.location ?? context.data.location.default()
    const pnyx = context.client.rpc(Pnyx)
    const options = { location }
    const [snapshots, setSnapshots] = createStore<Record<string, Snapshot>>({})
    const [now, setNow] = createSignal(Date.now())
    const asked = new Set<string>()
    let offered = false
    let openDialogs = 0
    /** The plugin's dialogs, counted while open, so that no offer covers one. */
    const dialog = {
      select: (<T,>(options: Parameters<typeof context.ui.dialog.select<T>>[0]) =>
        counted(context.ui.dialog.select<T>(options))) as typeof context.ui.dialog.select,
      prompt: ((options: Parameters<typeof context.ui.dialog.prompt>[0]) =>
        counted(context.ui.dialog.prompt(options))) as typeof context.ui.dialog.prompt,
      alert: ((options: Parameters<typeof context.ui.dialog.alert>[0]) =>
        counted(context.ui.dialog.alert(options))) as typeof context.ui.dialog.alert,
    }
    async function counted<T>(opened: Promise<T>): Promise<T> {
      openDialogs++
      try {
        return await opened
      } finally {
        openDialogs--
      }
    }

    const currentSession = () => {
      const route = context.ui.router.current()
      return route.type === 'session' ? route.sessionID : null
    }
    const isHere = (eventLocation: { directory?: string } | undefined) =>
      !eventLocation?.directory || eventLocation.directory === location?.directory
    /** Whether a session is the one on screen, or one of its subagents. */
    const isShown = (sessionID: string | null) => {
      const shown = currentSession()
      return sessionID === null || (shown !== null && context.data.session.family(shown).includes(sessionID))
    }

    async function refresh(sessionID: string | null): Promise<Snapshot | null> {
      const key = sessionID ?? ''
      try {
        const snapshot = (await pnyx.state({ sessionID: key }, options)) as Snapshot
        setSnapshots(key, snapshot)
        return snapshot
      } catch {
        return null
      }
    }

    const say = async (text: string) =>
      text.includes('\n')
        ? dialog.alert({ title: 'PNYX', message: text })
        : context.ui.toast.show({ title: 'PNYX', message: text, variant: 'info' })

    async function pickMode(sessionID: string | null): Promise<void> {
      const current = (snapshots[sessionID ?? ''] ?? (await refresh(sessionID)))?.behavior
      const mode = await dialog.select({ title: 'PNYX mode', current, options: MODE_OPTIONS })
      if (mode) await say(((await pnyx.setMode({ mode }, options)) as Said).text)
    }

    /** `/pnyx setup`: the URL, whether the key is set, the mode and the model map, one dialog at a time. */
    async function openSetup(sessionID: string | null): Promise<void> {
      let snapshot = await refresh(sessionID)
      if (!snapshot) return say('PNYX is not loaded on this server.')
      let draft: ModelMap = structuredClone(snapshot.saved ?? {})
      for (;;) {
        const how = (local: Snapshot['locals'][number]) => mappingOf(local, draft)
        const isSaved = snapshot.saved !== null && JSON.stringify(draft) === JSON.stringify(snapshot.saved)
        const choice = await dialog.select<string>({
          title: 'PNYX setup',
          options: [
            { title: `URL: ${snapshot.url}`, value: 'url', category: 'Connection' },
            {
              title: `API key: ${snapshot.keyState}`,
              value: 'key',
              category: 'Connection',
              description: snapshot.keyState === 'Set' ? undefined : 'opencode auth login pnyx',
            },
            { title: `Mode: ${snapshot.behavior}`, value: 'mode', category: 'Mode' },
            ...(snapshot.candidates.length > 0 && snapshot.locals.length > 0
              ? [
                  ...snapshot.locals.map(local => {
                    const { model, note } = how(local)
                    return {
                      title: `${local.label} → ${model?.model_name ?? 'no trace'}`,
                      value: `model:${local.key}`,
                      category: MODELS_CATEGORY,
                      description: `${local.providerID}${note}`,
                      disabled: local.source === 'option',
                    }
                  }),
                  {
                    title: isSaved ? '✓ Saved' : 'Save',
                    value: 'save',
                    category: MODELS_CATEGORY,
                    disabled: isSaved,
                  },
                ]
              : [
                  {
                    title:
                      snapshot.locals.length === 0
                        ? 'OpenCode offers no models yet'
                        : `PNYX models are not available: ${snapshot.checkText}`,
                    value: 'none',
                    category: 'Models',
                    disabled: true,
                  },
                ]),
          ],
        })
        if (!choice) return
        if (choice === 'url') {
          const typed = await dialog.prompt({ title: 'PNYX URL', value: snapshot.url })
          if (typed) {
            const { error } = (await pnyx.setUrl({ url: typed }, options)) as Saved
            if (error) await say(error)
          }
        } else if (choice === 'key') {
          await dialog.alert({
            title: 'PNYX API key',
            message:
              'In a terminal, run opencode auth login pnyx and paste the key: OpenCode keeps it, and the next prompt checks it, with no restart. opencode auth logout pnyx removes it. PNYX_TOKEN in the environment works too. Never paste the key in an opencode.json.',
          })
        } else if (choice === 'mode') {
          await pickMode(sessionID)
        } else if (choice === 'save') {
          const { error } = (await pnyx.saveMap({ map: draft }, options)) as Saved
          if (error) await say(error)
        } else if (choice.startsWith('model:')) {
          const local = snapshot.locals.find(one => `model:${one.key}` === choice)
          if (local) {
            const { model } = how(local)
            const picked = await dialog.select<string | null>({
              title: `PNYX model for ${local.label} (${local.providerID})`,
              current: model?.supplier_string ?? null,
              options: rowOptions(model, snapshot.candidates, local.source === 'suggested' ? local.pnyx : null),
            })
            if (picked !== undefined) {
              const candidate = snapshot.candidates.find(one => one.supplier_string === picked)
              draft = { ...draft, [local.key]: candidate ? toMapped(candidate) : picked === null ? null : model }
            }
          }
        }
        snapshot = (await refresh(sessionID)) ?? snapshot
      }
    }

    /** The first-start proposal and the changes to the map, each offered once per TUI. */
    async function offer(sessionID: string, onlyProposal = false): Promise<void> {
      const snapshot = await refresh(sessionID)
      if (!snapshot || offered || openDialogs > 0) return
      if (snapshot.proposal) {
        offered = true
        const answer = await dialog.select({
          title: 'PNYX: which PNYX model stands for each of your models',
          options: [
            { title: 'Use it', value: 'use', description: proposalText(snapshot.locals) },
            { title: 'Edit', value: 'edit' },
            { title: 'Not now', value: 'later' },
          ],
        })
        if (answer === 'use') {
          const { error } = (await pnyx.saveMap({ map: snapshot.proposal }, options)) as Saved
          if (error) await say(error)
        } else if (answer === 'edit') await openSetup(sessionID)
        else await pnyx.notNow({}, options)
      } else if (!onlyProposal && snapshot.changes.length > 0) {
        offered = true
        const answer = await dialog.select({
          title: `PNYX: ${snapshot.changes.join('; ')}.`,
          options: [
            { title: 'Update', value: 'update' },
            { title: 'Keep as is', value: 'keep' },
          ],
        })
        if (answer === 'update') await openSetup(sessionID)
        if (answer === 'keep') await pnyx.keepChanges({}, options)
      }
    }

    const stops = [
      pnyx.events.on('changed', event => {
        if (!isHere(event.location)) return
        const sessionID = (event.data.sessionID as string | null | undefined) ?? null
        // A check that ends after the band drew, as after a login, may bring the first map.
        for (const key of Object.keys(snapshots))
          if (sessionID === null || key === sessionID) void (key ? offer(key, true) : refresh(null))
      }),
      pnyx.events.on('notice', event => {
        if (!isHere(event.location) || !isShown((event.data.sessionID as string | null | undefined) ?? null)) return
        context.ui.toast.show({ title: 'PNYX', message: event.data.text as string, variant: 'warning' })
      }),
      pnyx.events.on('ask', async event => {
        const { id, sessionID, pick, from, until } = event.data as {
          id: string
          sessionID: string
          pick: string
          from: string
          until: number
        }
        if (!isHere(event.location) || !isShown(sessionID) || asked.has(id)) return
        asked.add(id)
        await pnyx.seen({ id }, options)
        // The question closes itself, and keeps the model, when its time is up.
        const timer = setTimeout(() => context.ui.dialog.clear(), Math.max(0, until - Date.now()))
        const pressed = await dialog.select<'yes' | 'no'>({
          title: `PNYX recommends ${pick} · switch from ${from}?`,
          options: [
            { title: `Switch to ${pick}`, value: 'yes', description: 'This prompt runs on it' },
            { title: `Keep ${from}`, value: 'no' },
          ],
        })
        clearTimeout(timer)
        // Esc before the time is up keeps the model at once; the timer's own close is left to the server.
        const answer = pressed ?? (Date.now() < until ? 'no' : undefined)
        if (answer) await pnyx.answer({ id, pressed: answer }, options)
      }),
    ]
    const ticking = setInterval(() => setNow(Date.now()), TICK_MS)

    context.keymap.layer(() => ({
      mode: 'global',
      commands: [
        {
          id: 'pnyx.command',
          title: 'PNYX status',
          group: 'PNYX',
          palette: true,
          slash: { name: 'pnyx', arguments: true },
          run: async input => {
            const sessionID = currentSession()
            const typed = typedOf(input)
            if (typed.kind === 'setup') return openSetup(sessionID)
            if (typed.kind === 'mode') return pickMode(sessionID)
            const { text } = (await pnyx.command({ sessionID: sessionID ?? '', args: typed.args }, options)) as Said
            await say(text)
            void refresh(sessionID)
          },
        },
      ],
    }))

    const removeSlot = context.ui.slot({
      append: 'session.composer.top',
      render: input => {
        void offer(input.sessionID)
        const snapshot = () => snapshots[input.sessionID]
        const model = () => context.ui.model.current()?.modelID ?? null
        return (
          <Show when={snapshot()}>
            {current => (
              <box flexDirection="column" flexShrink={0}>
                <Pieces pieces={firstLine(current(), model())} muted={context.theme.text.muted as string} />
                <Show when={secondLine(current(), now()).length > 0}>
                  <Pieces pieces={secondLine(current(), now())} muted={context.theme.text.muted as string} />
                </Show>
              </box>
            )}
          </Show>
        )
      },
    })

    return () => {
      stops.forEach(stop => stop())
      clearInterval(ticking)
      removeSlot()
    }
  },
})
