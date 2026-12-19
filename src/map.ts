import type { Change, Family, MappedModel, Model, ModelMap } from './types'

/** Least capable first. */
export const FAMILIES: readonly Family[] = ['haiku', 'sonnet', 'opus', 'fable']

export const EMPTY_MAP: ModelMap = { haiku: null, sonnet: null, opus: null, fable: null }

type Candidate = Model & MappedModel

/** The models a request can declare: frozen or live, with a known length, never a Pocket node or PNYX's own router. */
export function candidatesOf(models: Model[]): Candidate[] {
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

/**
 * A model named after a Claude model takes its row. The other rows fill from Fable down with the
 * best scored models left, one model per row, and none goes below a row under it.
 */
export function proposeMap(models: Model[], scores: Record<string, number>): ModelMap | null {
  const scoreOf = (model: MappedModel | null) => (model ? scores[model.supplier_string] : undefined) ?? -1
  const ranked = candidatesOf(models).sort((a, b) => scoreOf(b) - scoreOf(a))
  const map = { ...EMPTY_MAP }
  const isFree = (model: Candidate) => !FAMILIES.some(family => map[family]?.supplier_string === model.supplier_string)

  for (const family of FAMILIES) {
    const named = ranked.find(model => isFree(model) && new RegExp(`\\b${family}\\b`, 'i').test(model.model_name))

    if (named) map[family] = toMapped(named)
  }

  for (const [row, family] of [...FAMILIES.entries()].reverse()) {
    if (map[family]) continue

    const floor = Math.max(0, ...FAMILIES.slice(0, row).map(under => scoreOf(map[under])))
    const next = ranked.find(isFree)

    if (next && scoreOf(next) >= floor) map[family] = toMapped(next)
  }

  return FAMILIES.some(family => map[family]) ? map : null
}

export const changeKey = ({ supplier_string, kind }: Pick<Change, 'supplier_string' | 'kind'>) =>
  `${supplier_string} ${kind}`

/** A frozen model is no change: the user may have chosen it on purpose. */
export function findChanges(map: ModelMap, models: Model[]): Change[] {
  const changes = new Map<string, Change>()
  const seen = new Set<string>()

  for (const family of FAMILIES) {
    const mapped = map[family]

    if (!mapped) continue

    const { model_name, supplier_string } = mapped
    const report = (kind: Change['kind']) =>
      changes.set(changeKey({ supplier_string, kind }), { model_name, supplier_string, kind })

    if (!models.some(model => model.supplier_string === supplier_string)) report('gone')
    if (seen.has(supplier_string)) report('repeated')
    seen.add(supplier_string)
  }

  return [...changes.values()]
}
