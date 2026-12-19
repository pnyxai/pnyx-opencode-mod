/**
 * The model map: which PNYX catalogue model stands for each model OpenCode offers (a local
 * model), so PNYX can recommend one of them and price it at what OpenCode pays.
 */
import type { Change, MappedModel, Model, ModelMap } from './types'

/** USD per million tokens; a price left out is the one PNYX knows for the model, and 0 is free. */
export type Prices = { input?: number; output?: number; cache?: number }

/** A model OpenCode offers, as `ctx.model.list()` gives it. */
export type LocalModel = {
  providerID: string
  id: string
  name: string
  /** OpenCode's base prices for it, with no context tier; empty when OpenCode has none. */
  prices: Prices
}

/** One entry of the `models` option: the PNYX model a local model stands for, its prices, or both. */
export type ModelOption = string | ({ model?: string } & Prices)

/** Where a local model's PNYX model comes from: the option, the user's map, the same name, or a guess to confirm. */
export type Source = 'option' | 'chosen' | 'name' | 'suggested'

/** A local model and the PNYX catalogue model that stands for it. */
export type Row = { providerID: string; id: string; label: string; pnyx: MappedModel; prices: Prices; source: Source }

type Candidate = Model & MappedModel

/** The models a request can declare: frozen or live, with a known length, never a Pocket node or PNYX's own router. */
export function candidatesOf(models: readonly Model[]): Candidate[] {
  return models.filter(
    (model): model is Candidate =>
      model.supplier_string.startsWith('external_') &&
      !model.supplier_string.startsWith('external_pnyx_router') &&
      model.max_model_len !== null,
  )
}

export function toMapped({ model_name, supplier_string, max_model_len }: MappedModel): MappedModel {
  return { model_name, supplier_string, max_model_len }
}

export const nameOf = (model: Pick<MappedModel, 'supplier_string'>) => model.supplier_string.replace(/^external_/, '')

/** How the map and the `models` option name a local model. */
export const keyOf = ({ providerID, id }: Pick<LocalModel, 'providerID' | 'id'>) => `${providerID}/${id}`

/** A model name compared without its provider, case, punctuation, date or `latest`. */
export function normalized(name: string): string {
  return (name.split('/').at(-1) ?? name)
    .toLowerCase()
    .replace(/[._:\s]+/g, '-')
    .replace(/-(?:\d{8}|latest)$/, '')
}

/** Words that tell releases of one model apart, not one model from another. */
const RELEASE_WORDS = new Set(['preview', 'latest', 'instruct', 'it', 'exp'])

const compared = (x: readonly number[], y: readonly number[]) =>
  x.reduce((order, value, index) => order || value - y[index]!, 0)

/** Words that name a model's size, as `mini` or `pro`. */
const SIZE_WORDS = new Set(['nano', 'micro', 'mini', 'small', 'medium', 'large', 'lite', 'pro', 'max', 'ultra'])

/** A size in a model's name, as `8b`, `8x7b`, `a3b` or `mini`. */
const isSize = (part: string) => /^a?\d+(?:x\d+)?[bm]$/.test(part) || SIZE_WORDS.has(part)

/**
 * The PNYX model closest to a local one with no PNYX model of its name: one of the same line
 * whose every word the local name has, as `gemini-3-flash-preview` for `gemini-3.6-flash`, of
 * the same size and, when both names have a version, the same major one, since another size or
 * generation runs and costs otherwise; of those, the one that shares the most of the name, a
 * live one first. None when no model qualifies.
 */
export function suggestionFor(id: string, candidates: readonly Candidate[]): Candidate | null {
  const parts = (name: string) => normalized(name).split('-').filter(Boolean)
  const words = (name: string) => parts(name).filter(part => !/^\d/.test(part) && !RELEASE_WORDS.has(part))
  const sizes = (name: string) => parts(name).filter(isSize).sort().join()
  const major = (name: string) => {
    const version = parts(name).find(part => /^\d/.test(part) && !isSize(part))
    return version === undefined ? null : parseInt(version, 10)
  }
  const local = new Set(parts(id))
  const localWords = new Set(words(id))
  const shared = (name: string) => {
    const theirs = new Set(parts(name))
    const common = [...theirs].filter(part => local.has(part)).length
    return common / (local.size + theirs.size - common)
  }
  const qualifying = candidates.filter(one => {
    const name = nameOf(one)
    const [theirs, ours] = [major(name), major(id)]
    return (
      parts(name)[0] === parts(id)[0] &&
      words(name).every(word => localWords.has(word)) &&
      sizes(name) === sizes(id) &&
      (theirs === null || ours === null || theirs === ours)
    )
  })
  const order = (one: Candidate) => [-shared(nameOf(one)), one.live ? 0 : 1]
  return qualifying.sort((a, b) => compared(order(a), order(b)))[0] ?? null
}

const definedOf = (prices: Prices): Prices =>
  Object.fromEntries(Object.entries(prices).filter(([, value]) => typeof value === 'number' && value >= 0))

/**
 * The local models a request declares to PNYX. Each takes, in order: the PNYX model the
 * `models` option names for it, the one the user's map gives it (null: none), or the PNYX model
 * of the same name; with `suggest`, a model with none of these takes `suggestionFor`'s. Several
 * local models may stand for one PNYX model (`rowOfTag` picks among them). Prices are the
 * option's, else OpenCode's, each one on its own.
 */
export function localRows(
  locals: readonly LocalModel[],
  catalogue: readonly Model[],
  options: Readonly<Record<string, ModelOption>>,
  saved: ModelMap | null,
  suggest = false,
): Row[] {
  const candidates = candidatesOf(catalogue)
  const byName = (name: string) =>
    candidates.find(one => one.model_name === name || nameOf(one) === name || one.supplier_string === name)
  const sameName = (id: string) =>
    candidates.find(one => [one.model_name, nameOf(one)].some(name => normalized(name) === normalized(id)))
  const found = new Map<string, Row>()

  const pricesOf = (local: LocalModel) => {
    const option = options[keyOf(local)]
    const { model: _named, ...prices } = typeof option === 'string' ? { model: option } : (option ?? {})
    return { ...local.prices, ...definedOf(prices) }
  }
  const take = (local: LocalModel, pnyx: MappedModel | null | undefined, source: Source) => {
    if (!pnyx) return
    found.set(keyOf(local), {
      providerID: local.providerID,
      id: local.id,
      label: local.name,
      pnyx: toMapped(pnyx),
      prices: pricesOf(local),
      source,
    })
  }

  const open: LocalModel[] = []
  for (const local of locals) {
    const key = keyOf(local)
    const option = options[key]
    const named = typeof option === 'string' ? option : option?.model
    // A model named in the option is the only choice: a name PNYX does not list declares nothing.
    if (named !== undefined) take(local, byName(named), 'option')
    else if (saved && Object.hasOwn(saved, key)) take(local, saved[key], 'chosen')
    else open.push(local)
  }
  const guesses: [Source, (id: string) => Candidate | null | undefined][] = [['name', sameName]]
  if (suggest) guesses.push(['suggested', id => suggestionFor(id, candidates)])
  for (const [source, guess] of guesses) {
    for (const local of open) if (!found.has(keyOf(local))) take(local, guess(local.id), source)
  }
  return locals.flatMap(local => found.get(keyOf(local)) ?? [])
}

/**
 * The map PNYX proposes on the first start: every local model the `models` option leaves to the
 * map, with the PNYX model of its name or the closest one. Null when none has any.
 */
export function proposeMap(
  locals: readonly LocalModel[],
  catalogue: readonly Model[],
  options: Readonly<Record<string, ModelOption>>,
): ModelMap | null {
  const rows = localRows(locals, catalogue, options, null, true).filter(row => row.source !== 'option')
  return rows.length > 0 ? Object.fromEntries(rows.map(row => [keyOf(row), row.pnyx])) : null
}

/** The price segments of one entry, in PNYX's order; they stop at the first price left out. */
export function priceSegments({ input, output, cache }: Prices): string {
  const segments: string[] = []
  for (const value of [input, output, cache]) {
    if (value === undefined) break
    segments.push(String(Number(value.toFixed(6))))
  }
  return segments.map(one => `;${one}`).join('')
}

/**
 * The `Pnyx-Local-Suppliers` value: each PNYX name once, with its length and the prices of its
 * first row; rows sorted by `byChoice` put first the one a switch would run.
 */
export function suppliersOf(rows: readonly Row[]): string {
  const seen = new Set<string>()
  return rows
    .flatMap(row => {
      const name = nameOf(row.pnyx)
      if (seen.has(name)) return []
      seen.add(name)
      return [`${name};${row.pnyx.max_model_len}${priceSegments(row.prices)}`]
    })
    .join(',')
}

/**
 * Orders the rows that stand for one PNYX name as a request on `inUse` would choose among
 * them: the model in use; else one of the request's own provider, the one named as its PNYX
 * model first, then the shortest id (an alias over a dated one); else one of another provider,
 * in that order too.
 */
export function byChoice(inUse: Pick<Row, 'providerID' | 'id'>): (a: Row, b: Row) => number {
  const rank = (row: Row) => [
    row.providerID === inUse.providerID && row.id === inUse.id ? 0 : 1,
    row.providerID === inUse.providerID ? 0 : 1,
    normalized(row.id) === normalized(nameOf(row.pnyx)) ? 0 : 1,
    row.id.length,
  ]
  return (a, b) => compared(rank(a), rank(b))
}

/** The local model a recommended PNYX name means for a request on `inUse`, by `byChoice`; null when none stands for it. */
export function rowOfTag(rows: readonly Row[], tag: string, inUse: Pick<Row, 'providerID' | 'id'>): Row | null {
  return rows.filter(row => nameOf(row.pnyx) === tag).sort(byChoice(inUse))[0] ?? null
}

export const changeKey = ({ supplier_string, kind }: Pick<Change, 'supplier_string' | 'kind'>) =>
  `${supplier_string} ${kind}`

/** What no longer holds in a map: a PNYX model gone from the catalogue, once. A frozen model is no change: the user may have chosen it on purpose. */
export function findChanges(map: ModelMap, models: readonly Model[]): Change[] {
  const changes = new Map<string, Change>()
  for (const mapped of Object.values(map)) {
    if (!mapped || models.some(model => model.supplier_string === mapped.supplier_string)) continue
    const { model_name, supplier_string } = mapped
    changes.set(changeKey({ supplier_string, kind: 'gone' }), { model_name, supplier_string, kind: 'gone' })
  }
  return [...changes.values()]
}
