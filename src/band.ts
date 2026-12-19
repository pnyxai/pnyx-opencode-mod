import type { Snapshot } from './core'
import { ago, inTime, PORTAL } from './core'
import type { Behavior, Family, ModelMap } from './types'
import { FAMILIES } from './map'

/** One piece of the band: its words, and how to paint them. */
export type Piece = { text: string; color?: Color; bold?: true; dim?: true }

export type Color = 'green' | 'yellow' | 'red' | 'brand' | 'command' | Behavior | Family

const capitalized = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)
const LABELS: Record<Family, string> = { haiku: 'Haiku', sonnet: 'Sonnet', opus: 'Opus', fable: 'Fable' }

/** PNYX's latency: up to 1 s is fine, up to 3 s slow, more is too slow. */
export const latencyColor = (seconds: number): Color => (seconds <= 1 ? 'green' : seconds <= 3 ? 'yellow' : 'red')

/** `text` cut into pieces, every Claude row's name in that row's color. */
export function painted(text: string, base: Omit<Piece, 'text'> = {}): Piece[] {
  return text
    .split(/(Haiku|Sonnet|Opus|Fable)/)
    .filter(Boolean)
    .map(piece => {
      const family = FAMILIES.find(one => LABELS[one] === piece)
      return family ? { text: piece, color: family, bold: true } : { text: piece, ...base }
    })
}

/** The band's first line, as in the original: badge, version, status, mode, model, then spent and balance. */
export function firstLine(snapshot: Snapshot, model: string | null): Piece[] {
  const { line, version, spent } = snapshot
  const shown = model ?? snapshot.model
  const family = shown ? FAMILIES.find(one => shown.includes(one)) : undefined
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
      ? [{ text: '  Model: ', dim: true } as Piece, ...painted(family ? LABELS[family] : shown)]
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
      ...painted(`Recommends ${asking.pick} · switch from ${asking.from}?`),
      { text: ` · ${inTime(asking.until - now)}`, dim: true },
    ]
  }
  if (!lastRequest) return []
  return [
    { text: '  ↳ ', dim: true },
    ...painted(lastRequest.text),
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
 * The models a row's picker offers: none, the row's own, and every candidate no other
 * row has taken, so no model lands in two rows.
 */
export function rowOptions(
  family: Family,
  draft: ModelMap,
  candidates: Snapshot['candidates'],
): { title: string; value: string | null }[] {
  const current = draft[family]
  const taken = (name: string) =>
    FAMILIES.some(other => other !== family && draft[other]?.supplier_string === name) &&
    name !== current?.supplier_string
  const isListed = current !== null && candidates.some(one => one.supplier_string === current.supplier_string)
  return [
    { title: 'no trace', value: null },
    ...(current && !isListed ? [{ title: `${current.model_name} (gone)`, value: current.supplier_string }] : []),
    ...candidates
      .filter(one => !taken(one.supplier_string))
      .map(one => ({ title: `${one.model_name} (${one.live ? 'live' : 'frozen'})`, value: one.supplier_string })),
  ]
}
