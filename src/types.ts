export type Model = {
  model_name: string
  supplier_string: string
  max_model_len: number | null
  live: boolean
}

/** A model PNYX routes for the token, from `/relay/text-generation/v1/models`; `maxModelLen` is null when PNYX does not know it. */
export type RouterModel = { id: string; maxModelLen: number | null }

/** What the mod does when PNYX recommends another model. */
export type Behavior = 'observe' | 'ask' | 'switch'

export type MappedModel = Pick<Model, 'model_name' | 'supplier_string'> & { max_model_len: number }

/**
 * What the user chose for each OpenCode model, by `provider/model`: the PNYX model it stands
 * for, or null for none. A model left out follows the `models` option, then its name.
 */
export type ModelMap = Record<string, MappedModel | null>

export type Change = {
  model_name: string
  supplier_string: string
  kind: 'gone'
}

/** `reason` is PNYX's own message for a 401 or a 402. */
export type Failure =
  | { kind: 'invalid-token'; reason: string }
  | { kind: 'no-balance'; reason: string }
  | { kind: 'forbidden' }
  | { kind: 'unreachable'; reason: string }
  /** PNYX's limit for the token is used up; `ms` is how long it asked to wait. */
  | { kind: 'rate-limited'; ms: number }

export type Check = { kind: 'checking' | 'no-token' | 'ok' } | Failure

/** One request's outcome as the band shows it; `seconds` is PNYX's latency, when it answered, and `at` when it was shown. */
export type Outcome = { text: string; seconds: string | null; at: number }

export type Relays = {
  recommended: number
  late: number
  failed: number
  /** Remote mode: requests a remote model answered. */
  remote: number
  lastError: string | null
}

/** What the server keeps for the whole plugin: every session of this OpenCode location shares it. */
export type Shared = {
  check: Check
  models: Model[]
  /** What the storage holds. */
  saved: ModelMap | null
  /** Changes the user has not answered yet. */
  changes: Change[]
  /** `Pnyx-Budget-Total-Usd` of the last answer that carried it, as PNYX sent it. */
  balance: string | null
  /** Why the last `/healthz` failed; null while it answers. */
  down: string | null
  /** Until when PNYX asked not to be called (a 429); nothing goes to it before then. */
  limitedUntil: number | null
  behavior: Behavior
  url: string
  /** The map PNYX proposed on the first start, until the user answers it. */
  proposal: ModelMap | null
  /** Remote mode: PNYX may answer with a remote model of the routing profile. */
  remote?: boolean
}

/** What the server keeps for one OpenCode session. */
export type SessionState = {
  /** `/pnyx off` for this session, or `/pnyx off project` for the project it runs in. */
  off: 'session' | 'project' | null
  /**
   * What this session's main requests cost at OpenCode's prices, how many ran on each model, by
   * its name, how many a remote model answered, and how many went to PNYX's own models (`routed`),
   * at PNYX's charge.
   */
  spend: { cost: number; requests: Record<string, number>; remote: number; routed: number }
  /** Why PNYX refused every relay of this session, if it did. */
  stopped: string | null
  /** The stop is one that `/pnyx` cannot see fixed: a charge, or the profile. */
  isStopFinal: boolean
  /** PNYX refused the token (401): a new token lets the session go on. */
  isTokenStop: boolean
  relays: Relays
  /** What happened to the last request that went to PNYX, and how long PNYX took. */
  lastRequest: Outcome | null
  /** The prompt now running, counted from 1; each `experimental.step` with `first` opens the next. */
  prompt: number
  /** The model a prompt goes on with once decided; null keeps the one in use. */
  decided: { prompt: number; model: string | null } | null
  /** The open switch question, while one is. */
  asking: Asking | null
  /** The model the mod moved this session from and to, so a session with no model of its own does not stay moved. */
  moved: { from: string; to: string } | null
  /** The model of the session's last main request, as `gemini-3-flash-preview`. */
  model: string | null
}

/** `pick` and `from` are the models' names, as the question shows them. */
export type Asking = { id: string; sessionID: string; pick: string; from: string; until: number }
