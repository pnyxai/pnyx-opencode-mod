/** @jsxImportSource @opentui/solid */
import { Plugin } from '@opencode/plugin/tui'
import { TextAttributes } from '@opentui/core'
import { createSignal, For, Show } from 'solid-js'
import { createStore } from 'solid-js/store'

import { firstLine, MODE_OPTIONS, rowOptions, secondLine, typedOf } from './band'
import type { Color, Piece } from './band'
import { describeMap } from './core'
import type { Snapshot } from './core'
import { FAMILIES } from './map'
import { Pnyx } from './rpc'
import type { Family, MappedModel, ModelMap } from './types'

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
  haiku: '#4ADE80',
  sonnet: '#60A5FA',
  opus: '#FB923C',
  fable: '#F472B6',
}
const LABELS: Record<Family, string> = { haiku: 'Haiku', sonnet: 'Sonnet', opus: 'Opus', fable: 'Fable' }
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
        ? context.ui.dialog.alert({ title: 'PNYX', message: text })
        : context.ui.toast.show({ title: 'PNYX', message: text, variant: 'info' })

    async function pickMode(sessionID: string | null): Promise<void> {
      const current = (snapshots[sessionID ?? ''] ?? (await refresh(sessionID)))?.behavior
      const mode = await context.ui.dialog.select({ title: 'PNYX mode', current, options: MODE_OPTIONS })
      if (mode) await say(((await pnyx.setMode({ mode }, options)) as Said).text)
    }

    /** `/pnyx setup`: the URL, whether the key is set, the mode and the model map, one dialog at a time. */
    async function openSetup(sessionID: string | null): Promise<void> {
      let snapshot = await refresh(sessionID)
      if (!snapshot) return say('PNYX is not loaded on this server.')
      let draft: ModelMap = structuredClone(
        snapshot.saved ?? { haiku: null, sonnet: null, opus: null, fable: null },
      ) as ModelMap
      for (;;) {
        const isSaved = JSON.stringify(draft) === JSON.stringify(snapshot.saved)
        const repeated = FAMILIES.filter(family =>
          FAMILIES.some(
            other =>
              other !== family && draft[other] && draft[other]?.supplier_string === draft[family]?.supplier_string,
          ),
        )
        const choice = await context.ui.dialog.select<string>({
          title: 'PNYX setup',
          options: [
            { title: `URL: ${snapshot.url}`, value: 'url', category: 'Connection' },
            {
              title: `API key: ${snapshot.keyState}`,
              value: 'key',
              category: 'Connection',
              description: snapshot.keyState === 'Set' ? undefined : 'set PNYX_TOKEN and restart OpenCode',
            },
            { title: `Mode: ${snapshot.behavior}`, value: 'mode', category: 'Mode' },
            ...(snapshot.candidates.length > 0
              ? [
                  ...FAMILIES.map(family => ({
                    title: `${LABELS[family]} → ${draft[family]?.model_name ?? 'no trace'}`,
                    value: family,
                    category: 'Models: which PNYX model stands for each Claude model?',
                  })),
                  {
                    title: repeated.length > 0 ? 'In two rows: change one to save' : isSaved ? '✓ Saved' : 'Save',
                    value: 'save',
                    category: 'Models: which PNYX model stands for each Claude model?',
                    disabled: repeated.length > 0 || isSaved,
                  },
                ]
              : [
                  {
                    title: `PNYX models are not available: ${snapshot.checkText}`,
                    value: 'none',
                    category: 'Models',
                    disabled: true,
                  },
                ]),
          ],
        })
        if (!choice) return
        if (choice === 'url') {
          const typed = await context.ui.dialog.prompt({ title: 'PNYX URL', value: snapshot.url })
          if (typed) {
            const { error } = (await pnyx.setUrl({ url: typed }, options)) as Saved
            if (error) await say(error)
          }
        } else if (choice === 'key') {
          await context.ui.dialog.alert({
            title: 'PNYX API key',
            message:
              'OpenCode has no masked setting for plugins, so the key comes from the environment: set PNYX_TOKEN, or "token": "{env:PNYX_TOKEN}" in the plugin options, and restart OpenCode. Never paste the key in an opencode.json of a project.',
          })
        } else if (choice === 'mode') {
          await pickMode(sessionID)
        } else if (choice === 'save') {
          const { error } = (await pnyx.saveMap({ map: draft }, options)) as Saved
          if (error) await say(error)
        } else if ((FAMILIES as readonly string[]).includes(choice)) {
          const family = choice as Family
          const picked = await context.ui.dialog.select<string | null>({
            title: `PNYX model for ${LABELS[family]}`,
            current: draft[family]?.supplier_string ?? null,
            options: rowOptions(family, draft, snapshot.candidates),
          })
          if (picked !== undefined) {
            const candidate = snapshot.candidates.find(one => one.supplier_string === picked)
            draft = {
              ...draft,
              [family]: candidate
                ? ({
                    model_name: candidate.model_name,
                    supplier_string: candidate.supplier_string,
                    max_model_len: candidate.max_model_len,
                  } satisfies MappedModel)
                : picked === null
                  ? null
                  : draft[family],
            }
          }
        }
        snapshot = (await refresh(sessionID)) ?? snapshot
      }
    }

    /** The first-start proposal and the changes to the map, each offered once per TUI. */
    async function offer(sessionID: string): Promise<void> {
      const snapshot = await refresh(sessionID)
      if (!snapshot || offered) return
      if (snapshot.proposal) {
        offered = true
        const answer = await context.ui.dialog.select({
          title: 'PNYX',
          options: [
            { title: 'Use it', value: 'use', description: describeMap(snapshot.proposal).replaceAll('\n', ' · ') },
            { title: 'Edit', value: 'edit' },
            { title: 'Not now', value: 'later' },
          ],
        })
        if (answer === 'use') {
          const { error } = (await pnyx.saveMap({ map: snapshot.proposal }, options)) as Saved
          if (error) await say(error)
        } else if (answer === 'edit') await openSetup(sessionID)
        else await pnyx.notNow({}, options)
      } else if (snapshot.changes.length > 0) {
        offered = true
        const answer = await context.ui.dialog.select({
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
        for (const key of Object.keys(snapshots)) if (sessionID === null || key === sessionID) void refresh(key || null)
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
        const pressed = await context.ui.dialog.select<'yes' | 'no'>({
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
