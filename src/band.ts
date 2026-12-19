import type { Snapshot } from './core'
import { ago, inTime, PORTAL } from './core'
import type { Behavior, MappedModel, ModelMap } from './types'

/** One piece of the band: its words, and how to paint them. */
export type Piece = { text: string; color?: Color; bold?: true; dim?: true }

export type Color = 'green' | 'yellow' | 'red' | 'brand' | 'command' | Behavior

const capitalized = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)

/** PNYX's latency: up to 1 s is fine, up to 3 s slow, more is too slow. */
export const latencyColor = (seconds: number): Color => (seconds <= 1 ? 'green' : seconds <= 3 ? 'yellow' : 'red')

/** The band's first line, as in the original: badge, version, status, mode, model, then spent and balance. */
export function firstLine(snapshot: Snapshot, model: string | null): Piece[] {
  const { line, version, spent } = snapshot
  const id = model ?? snapshot.model
  // OpenCode's name for it, as the question and the last decision say it.
  const shown = id && (snapshot.locals.find(one => one.key.endsWith(`/${id}`))?.label ?? id)
  return [
    { text: ' PNYX ', color: 'brand', bold: true },
    { text: `  v${version}`, dim: true },
    ...line.facts.flatMap((fact, index): Piece[] => [
      { text: index === 0 ? '  Status: ' : ' · ', dim: true },
      { text: fact, ...(index === 0 && line.color && { color: line.color }) },
    ]),
    ...(line.behavior
      ? [
          { text: '  Mode: ', dim: true } as Piece,
          { text: capitalized(line.behavior), color: line.behavior, bold: true } as Piece,
        ]
      : []),
    ...(line.behavior && shown
      ? [{ text: '  Model: ', dim: true } as Piece, { text: shown, bold: true } as Piece]
      : []),
    ...(line.portal ? [{ text: '  │ ', dim: true } as Piece, { text: PORTAL.replace('https://', '') } as Piece] : []),
    ...(line.command
      ? [{ text: '  │ ', dim: true } as Piece, { text: line.command, color: 'command', bold: true } as Piece]
      : []),
    ...(spent ? [{ text: '  Spent: ', dim: true } as Piece, { text: spent } as Piece] : []),
    ...(line.balance
      ? [
          { text: spent ? ' · Balance: ' : '  Balance: ', dim: true } as Piece,
          { text: `$${line.balance}`, bold: true } as Piece,
        ]
      : []),
  ]
}

/** The band's second line: the open question with its countdown, or the last decision; none before the first. */
export function secondLine(snapshot: Snapshot, now: number): Piece[] {
  const { asking, lastRequest } = snapshot
  if (asking && now < asking.until) {
    return [
      { text: '  ↳ ', dim: true },
      { text: `Recommends ${asking.pick} · switch from ${asking.from}?` },
      { text: ` · ${inTime(asking.until - now)}`, dim: true },
    ]
  }
  if (!lastRequest) return []
  return [
    { text: '  ↳ ', dim: true },
    { text: lastRequest.text },
    ...(lastRequest.seconds !== null
      ? [{ text: ` · ${lastRequest.seconds} s`, color: latencyColor(Number(lastRequest.seconds)) }]
      : []),
    { text: ` · ${ago(now - lastRequest.at)}`, dim: true },
  ]
}

/** The words of a line, for a test or a terminal that draws no color. */
export const plain = (pieces: readonly Piece[]) => pieces.map(piece => piece.text).join('')

/** What `/pnyx …` asks the TUI to do: open a dialog of its own, or ask the server in words. */
export type Typed = { kind: 'setup' } | { kind: 'mode' } | { kind: 'server'; args: string }

/** The arguments of `/pnyx`, whether the TUI passes the whole prompt or only what follows the command. */
export function typedOf(input: string | undefined): Typed {
  const args = (input ?? '').trim().replace(/^\/pnyx\b\s*/, '')
  const [word = '', choice] = args.split(/\s+/)
  if (word === 'setup' && !choice) return { kind: 'setup' }
  if (word === 'mode' && !choice) return { kind: 'mode' }
  return { kind: 'server', args }
}

export const MODE_OPTIONS: { value: Behavior; title: string }[] = [
  { value: 'observe', title: 'Observe: only show the recommendation' },
  { value: 'ask', title: 'Ask: ask before switching' },
  { value: 'switch', title: 'Switch: switch without asking' },
]

/**
 * The PNYX models one local model's picker offers: none, its own when PNYX no longer lists it,
 * the suggested one first, then every other candidate.
 */
export function rowOptions(
  current: MappedModel | null,
  candidates: Snapshot['candidates'],
  suggestion: MappedModel | null,
): { title: string; value: string | null }[] {
  const isListed = (model: MappedModel) => candidates.some(one => one.supplier_string === model.supplier_string)
  const suggested = suggestion && candidates.find(one => one.supplier_string === suggestion.supplier_string)
  return [
    { title: 'no trace', value: null },
    ...(current && !isListed(current)
      ? [{ title: `${current.model_name} (gone)`, value: current.supplier_string }]
      : []),
    ...(suggested ? [{ title: `${suggested.model_name} (suggested)`, value: suggested.supplier_string }] : []),
    ...candidates
      .filter(one => one !== suggested)
      .map(one => ({ title: `${one.model_name} (${one.live ? 'live' : 'frozen'})`, value: one.supplier_string })),
  ]
}

type Local = Snapshot['locals'][number]

/** The PNYX model a local model stands for with the setup's `draft`, and how the setup says it got it. */
export function mappingOf(local: Local, draft: ModelMap): { model: MappedModel | null; note: string } {
  if (local.source === 'option') return { model: local.pnyx, note: ' · set in the plugin options' }
  if (Object.hasOwn(draft, local.key)) return { model: draft[local.key] ?? null, note: '' }
  if (local.source === 'name') return { model: local.pnyx, note: ' · same name' }
  if (local.source === 'suggested') return { model: null, note: ` · suggested: ${local.pnyx?.model_name}` }
  return { model: null, note: '' }
}

/** The first-start proposal as its dialog says it: how many models go by name and how many by a suggestion, then each. */
export function proposalText(locals: readonly Local[]): string {
  const named = locals.filter(one => one.source === 'name')
  const suggested = locals.filter(one => one.source === 'suggested')
  return [
    `${named.length} by name, ${suggested.length} suggested`,
    ...[...named, ...suggested].map(
      one => `${one.label} → ${one.pnyx?.model_name}${one.source === 'suggested' ? ' (suggested)' : ''}`,
    ),
  ].join(' · ')
}
