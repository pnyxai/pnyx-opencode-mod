import type {
  Behavior,
  Change,
  Check,
  MappedModel,
  ModelMap,
  Outcome,
  Relays,
  RouterModel,
  SessionState,
  Shared,
} from './types'
import { headerOf, printable } from './http'
import type { Connection, Http } from './http'
import { checkHealth, fetchBalance, fetchModels, fetchRouterModels } from './insights'
import { byChoice, candidatesOf, changeKey, findChanges, keyOf, localRows, proposeMap, rowOfTag } from './map'
import type { LocalModel, ModelOption, Row, Source } from './map'
import { relay, reportUsage } from './trace'
import type { Relayed, Stored, Tokens } from './trace'
import { askRemote, bodyOf, formatPathOf, forOpenCode, numberOf } from './remote'
import type { Fetch } from './remote'

export const HEALTH_EVERY_MS = 60_000
/** How often the server checks whether a 429 pause is over. */
export const TICK_MS = 5_000
/** How long a model request waits for PNYX's recommendation. */
export const WAIT_MS = 6_000
/** How long a switch question waits for the user before the prompt goes on unchanged. */
export const ASK_MS = 30_000
/** How long the server waits for a TUI to say it shows the question; none: nobody to ask. */
export const SEEN_MS = 2_000
/** The longest pause after a 429: a daily limit can ask for hours, and a plan paid for meanwhile lifts it. */
export const RETRY_MS = 15 * 60_000

export const DEFAULT_URL = 'https://gateway.pnyxai.com'
const DEFAULT_BEHAVIOR: Behavior = 'ask'
/** Where the API key is set: OpenCode keeps it, and the plugin reads it on each call. */
export const SET_TOKEN = 'opencode auth login pnyx'
/** The OpenCode provider of the models PNYX routes, which uses the same token. */
export const PROVIDER_ID = 'pnyx'
const NO_TRACES = 'No traces will be recorded'
/** PNYX's portal, where a user signs in to see the token and the balance */
export const PORTAL = 'https://app.pnyxai.com'
const BEHAVIORS: Record<Behavior, string> = {
  observe: 'PNYX now only shows its recommendation: the model never changes.',
  ask: 'PNYX now asks before switching to the recommended model.',
  switch: 'PNYX now switches to the recommended model without asking.',
}
const CHANGE_BEHAVIOR = 'Use /pnyx mode observe, ask or switch.'

export type Clock = {
  now: () => number
  /** Milliseconds on a clock that only goes forward, for durations: a resync of the system clock moves `now`. */
  elapsed: () => number
  sleep: (ms: number) => Promise<void>
  /** Runs `run` every `ms` until the returned function is called. */
  every: (ms: number, run: () => void) => () => void
}

export type Storage = {
  get: (key: string) => Promise<unknown>
  set: (key: string, value: unknown) => Promise<void>
  remove: (key: string) => Promise<void>
}

/** A model as OpenCode names it for one request. */
export type ModelRef = { providerID: string; id: string; variant?: string }
/** OpenCode's retry decision, as its `retry` hook gives it. */
export type RetryDecision = { retry: false } | { retry: true; delay: number }

/** What the server part asks OpenCode for; `index.ts` builds it from the plugin context, tests from fakes. */
export type Host = {
  http: Http
  clock: Clock
  storage: Storage
  /** The session's stored messages, as `ctx.session.context` gives them. */
  conversation: (sessionID: string) => Promise<readonly Stored[]>
  /** The session's parent, if it is a subagent's, and whether it has a model of its own. */
  session: (sessionID: string) => Promise<{ parentID: string | null; hasModel: boolean }>
  /** This location's project directory, which `/pnyx off project` keeps off. */
  project: string
  /** Tells every TUI something changed (`changed`), to ask a question (`ask`), or to pop a notice (`notice`). */
  emit: (event: Emitted) => void
  log: (message: string) => void
  /** The plugin's version and OpenCode's, for the `User-Agent`. */
  versions: { plugin: string; opencode: string }
  /** Every model OpenCode offers, with its prices. */
  locals: () => Promise<readonly LocalModel[]>
  /** The PNYX token OpenCode holds now: `opencode auth login pnyx`, the environment, or the plugin options. */
  token: () => Promise<string>
  /** Remote mode: a fetch whose answer can stream. */
  fetch?: Fetch
  /**
   * Offers OpenCode the models PNYX routes for the token now, as `pnyx/<model>`, at `url`, the
   * PNYX URL in use; none without a token.
   */
  routerModels: (models: RouterModel[], url: string) => void
}

/** One model request as OpenCode is about to send it, from the `http.request` hook. */
export type Outgoing = { sessionID: string; kind: string; model: ModelRef; url: string; body: string }

export type Emitted =
  | { type: 'changed'; sessionID: string | null }
  | { type: 'ask'; id: string; sessionID: string; pick: string; from: string; until: number }
  | { type: 'notice'; sessionID: string | null; text: string }

/** One `experimental.model.resolve` of a request, as the hook gives it. */
export type Resolve = { sessionID: string; kind: string; model: ModelRef }

type Pressed = 'yes' | 'no'
/** `token`: the one the relay went with, for its trace's usage update. */
type Answered = { answer: Relayed; seconds: string; token?: string }

/** A relay waiting for its step, then the step it was made for. */
type Pending = { relayed: Promise<Answered>; startedAt: number }
type Step = Pending & {
  sessionID: string
  model: ModelRef
  started: number
  firstToken: number | null
  /** Remote mode: the relay comes from the request's `http.request`, which may run after the step starts. */
  awaiting?: true
}

/** Everything the band, `/pnyx` and the setup dialogs show for one session. */
export type Snapshot = {
  version: string
  url: string
  keyState: 'Missing' | 'Rejected' | 'Set'
  behavior: Behavior
  line: Line
  model: string | null
  spent: string | null
  lastRequest: Outcome | null
  asking: { id: string; pick: string; from: string; until: number } | null
  changes: string[]
  /** The map PNYX proposes, while the first start waits for the user's answer. */
  proposal: ModelMap | null
  saved: ModelMap | null
  /** Each model OpenCode offers and the PNYX model it stands for now, or would by a guess to confirm. */
  locals: { key: string; providerID: string; label: string; pnyx: MappedModel | null; source: Source | null }[]
  /** Every PNYX model a local model can map to, by name, while PNYX lists them. */
  candidates: { supplier_string: string; model_name: string; live: boolean; max_model_len: number }[]
  checkText: string
  isOff: boolean
}

/**
 * The band's first line: plain facts, then, once PNYX answers, the behavior and the
 * balance; `color` paints the status.
 */
export type Line = {
  facts: string[]
  behavior?: Behavior
  balance?: string
  color?: 'green' | 'yellow' | 'red'
  command?: string
  portal?: true
}

/** A stored map, keyed `provider/model`; the four Claude rows of earlier versions (`haiku`, …) are no map. */
const mapOf = (stored: unknown): ModelMap | null =>
  stored && typeof stored === 'object' && Object.keys(stored).every(key => key.includes('/'))
    ? (stored as ModelMap)
    : null

const capitalized = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)

export const isBehavior = (word: string | undefined): word is Behavior => !!word && Object.hasOwn(BEHAVIORS, word)

/** Why a URL is not one the token may go to, or null. */
export function urlProblemOf(typed: string): string | null {
  const url = typed.trim().replace(/\/+$/, '')
  if (!/^https?:\/\/[^\s/]+(\/\S*)?$/.test(url)) return `"${typed.trim()}" is not a URL: it was not saved.`
  // The token goes wherever this points: never in clear over the network, never to a host hidden after an `@`.
  const isLocal = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(url)
  if ((!url.startsWith('https://') && !isLocal) || /^https?:\/\/[^/]*@/.test(url)) {
    return `"${typed.trim()}" was not saved: use an https:// URL with no user name (http:// only for localhost).`
  }
  return null
}

export function describeCheck(check: Check): string {
  switch (check.kind) {
    case 'checking':
      return 'checking'
    case 'no-token':
      return 'not checked, there is no token'
    case 'ok':
      return 'ok'
    case 'invalid-token':
      return check.reason
    case 'no-balance':
      return `no balance (${check.reason})`
    case 'forbidden':
      return 'this routing profile cannot read insights'
    case 'unreachable':
      return `unreachable (${check.reason})`
    case 'rate-limited':
      return 'rate limited'
  }
}

const describeChange = ({ model_name }: Change) => `${model_name} is gone from PNYX`

/** A wait ahead, as the band says it: seconds, minutes or hours. */
export function inTime(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000))
  if (seconds < 60) return `${seconds} s`
  return seconds < 3600 ? `${Math.ceil(seconds / 60)} min` : `${Math.ceil(seconds / 3600)} h`
}

/** How long ago, as the band says it: seconds in steps of the tick, then minutes, then hours. */
export function ago(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  if (seconds < TICK_MS / 1000) return 'just now'
  if (seconds < 60) return `${seconds} s ago`
  return seconds < 3600 ? `${Math.floor(seconds / 60)} min ago` : `${Math.floor(seconds / 3600)} h ago`
}

export function routingLine(
  { check, saved, changes, balance, down, behavior, limitedUntil, remote }: Shared,
  { off, stopped }: Pick<SessionState, 'off' | 'stopped'>,
  now: number,
): Line {
  if (off === 'project') return { facts: ['Off for this project'], color: 'yellow', command: '/pnyx on project' }
  if (off) return { facts: ['Off for this session'], color: 'yellow', command: '/pnyx on' }
  if (stopped) return { facts: [`Stopped for this session (${stopped})`], color: 'red', portal: true }
  if (limitedUntil !== null)
    return { facts: [`Rate limited (retry in ${inTime(limitedUntil - now)})`], color: 'yellow', command: '/pnyx' }

  switch (check.kind) {
    case 'checking':
      return { facts: ['Checking…'] }
    case 'no-token':
      return { facts: ['API key required'], color: 'red', command: SET_TOKEN }
    case 'invalid-token':
    case 'forbidden':
      return { facts: [capitalized(describeCheck(check)), NO_TRACES], color: 'red', command: SET_TOKEN, portal: true }
    case 'no-balance':
      return { facts: [capitalized(describeCheck(check)), NO_TRACES], color: 'red', portal: true }
    case 'unreachable':
    case 'rate-limited':
      return { facts: [capitalized(describeCheck(check))], color: 'yellow' }
  }

  const usd = Number(balance)
  const isAllWell = !down && saved !== null && changes.length === 0

  return {
    facts: [
      down ? `Unreachable (${down})` : 'Connected',
      ...(saved ? [] : ['No model map, see /pnyx setup']),
      ...(remote ? ['Remote models on'] : []),
    ],
    behavior,
    // Four decimals: one relay costs about USD 0.0001, which two would never show.
    ...(balance !== null && Number.isFinite(usd) && { balance: usd.toFixed(4) }),
    color: isAllWell ? 'green' : 'yellow',
  }
}

/** A cost in USD to the cent, as `$0.44`; below half a cent, `<$0.01`. */
export function formatCost(usd: number): string {
  return usd < 0.005 ? '<$0.01' : `$${usd.toFixed(2)}`
}

/** What the session's main requests cost and where they ran, as `$0.12 · Gemini 3 Flash ×7 · Remote ×3`; none before the first. */
export function spentOf({ cost, requests, remote }: SessionState['spend']): string | null {
  const ran = Object.entries(requests)
  if (ran.length === 0 && !remote) return null
  return [
    formatCost(cost),
    ...ran.map(([label, count]) => `${label} ×${count}`),
    ...(remote ? [`Remote ×${remote}`] : []),
  ].join(' · ')
}

const newSession = (): SessionState => ({
  off: null,
  spend: { cost: 0, requests: {}, remote: 0, routed: 0 },
  stopped: null,
  isStopFinal: false,
  isTokenStop: false,
  relays: { recommended: 0, late: 0, failed: 0, remote: 0, lastError: null },
  lastRequest: null,
  prompt: 0,
  decided: null,
  asking: null,
  moved: null,
  model: null,
})

/** The server part's state and behavior, for every session of one OpenCode location. */
export type Configured = {
  url?: string
  /** Remote mode: send each request to PNYX, which may answer it with a remote model. */
  remote?: boolean
  /** Remote mode: the PNYX model and prices of local models, by `provider/model`. */
  models?: Readonly<Record<string, ModelOption>>
}

export function createCore(host: Host, configured: Configured = {}) {
  const { clock } = host
  // A URL from the plugin options stands in for the gateway's until one is set in /pnyx setup.
  const defaultUrl =
    configured.url && !urlProblemOf(configured.url) ? configured.url.trim().replace(/\/+$/, '') : DEFAULT_URL
  if (configured.url && defaultUrl === DEFAULT_URL) host.log(urlProblemOf(configured.url)!)
  const connection: Connection = {
    url: defaultUrl,
    token: '',
    agent: `pnyx-opencode-mod/${host.versions.plugin} opencode/${host.versions.opencode}`,
  }
  const shared: Shared = {
    check: { kind: 'checking' },
    models: [],
    saved: null,
    changes: [],
    balance: null,
    down: null,
    limitedUntil: null,
    behavior: DEFAULT_BEHAVIOR,
    url: defaultUrl,
    proposal: null,
    remote: configured.remote === true && host.fetch !== undefined,
  }
  const sessions = new Map<string, SessionState>()
  const parents = new Map<string, string | null>()
  const pending = new Map<string, Pending>()
  const steps = new Map<string, Step>()
  /** Answers the open question of each session, while one is open. */
  const answering = new Map<string, (pressed: Pressed) => void>()
  const seen = new Map<string, () => void>()
  let asked = 0
  let stopTimers: (() => void)[] = []
  let modelsTriedAt = -Infinity
  /** What OpenCode offered when last asked, for the setup dialogs, which cannot wait for it. */
  let locals: readonly LocalModel[] = []
  const options = configured.models ?? {}

  /** The first start offers a map until the user saves one or leaves it for now. */
  let offering = false

  /** When each model a switch moved to and its provider then failed, by `provider/model`, may be declared again. */
  const failedUntil = new Map<string, number>()

  /** OpenCode's models; when it fails to list them, the last list read. */
  async function readLocals(): Promise<readonly LocalModel[]> {
    try {
      // PNYX's own models are PNYX's to route: they stand for no PNYX model.
      locals = (await host.locals()).filter(one => one.providerID !== PROVIDER_ID)
    } catch (error) {
      host.log(`OpenCode's model list failed, the last one stays: ${(error as Error).message}`)
    }
    return locals
  }

  /**
   * Reads OpenCode's models again for the dialogs, and the map on offer with them: OpenCode
   * may list a provider's models only some time after the plugin loads.
   */
  async function refreshLocals(): Promise<void> {
    await followToken(false)
    await readLocals()
    if (offering) shared.proposal = proposeMap(locals, shared.models, options)
  }

  const sessionOf = (sessionID: string) => {
    let state = sessions.get(sessionID)
    if (!state) sessions.set(sessionID, (state = newSession()))
    return state
  }
  const changed = (sessionID: string | null = null) => host.emit({ type: 'changed', sessionID })

  /** Whether a session is a subagent's, and its root, which names it to PNYX. */
  async function parentOf(sessionID: string): Promise<string | null> {
    if (!parents.has(sessionID)) parents.set(sessionID, (await host.session(sessionID)).parentID)
    return parents.get(sessionID) ?? null
  }
  async function rootOf(sessionID: string): Promise<string> {
    let id = sessionID
    for (let parent = await parentOf(id); parent; parent = await parentOf(id)) id = parent
    return id
  }

  async function checkSetup(): Promise<void> {
    const saved = mapOf(await host.storage.get('map'))
    const stored = (await host.storage.get('behavior')) as string | undefined
    shared.behavior = isBehavior(stored) ? stored : DEFAULT_BEHAVIOR
    shared.url = connection.url = (((await host.storage.get('url')) as string | undefined) ?? defaultUrl).replace(
      /\/+$/,
      '',
    )
    shared.saved = saved
    shared.changes = []
    shared.proposal = null
    offering = false
    await readLocals()

    if (!connection.token) {
      shared.check = { kind: 'no-token' }
      shared.models = []
      offerRouterModels([])
      return changed()
    }

    const { check, models, balance } = await fetchModels(host.http, connection)
    Object.assign(shared, { check, models, balance })
    // A models read that PNYX answered means the token may call again.
    if (check.kind === 'ok') shared.limitedUntil = null
    if (check.kind === 'rate-limited') limit(check.ms)
    // A refused token cannot call PNYX's own models either.
    if (check.kind === 'invalid-token') offerRouterModels([])
    if (check.kind === 'ok') {
      const routed = await fetchRouterModels(host.http, connection)
      if ('models' in routed) offerRouterModels(routed.models)
      else host.log(`PNYX/router models not read, the last ones stay: ${routed.error}`)
      if (saved) await noticeChanges(findChanges(saved, models))
      else {
        offering = true
        shared.proposal = proposeMap(locals, models, options)
      }
    }
    changed()
  }

  let offeredRouterModels: string | null = null

  /** Offers OpenCode PNYX's own models, when they changed. */
  function offerRouterModels(models: RouterModel[]): void {
    const offered = JSON.stringify([connection.url, models])
    if (offered === offeredRouterModels) return
    offeredRouterModels = offered
    host.routerModels(models, connection.url)
  }

  async function noticeChanges(changes: Change[]): Promise<void> {
    const kept = ((await host.storage.get('kept')) as string[] | undefined) ?? []
    const stillTrue = kept.filter(key => changes.some(one => changeKey(one) === key))
    // A model that came back and goes away again is a new change.
    if (stillTrue.length < kept.length) await host.storage.set('kept', stillTrue)
    shared.changes = changes.filter(one => !stillTrue.includes(changeKey(one)))
  }

  async function saveMap(map: ModelMap): Promise<string | null> {
    await host.storage.set('map', map)
    shared.saved = map
    shared.proposal = null
    offering = false
    await keepChanges()
    return null
  }

  async function keepChanges(): Promise<void> {
    await host.storage.set('kept', findChanges(shared.saved ?? {}, shared.models).map(changeKey))
    shared.changes = []
    changed()
  }

  /** Keeps a URL typed in the setup for every session, or says why not, and checks PNYX there. */
  async function setUrl(typed: string): Promise<string | null> {
    const problem = urlProblemOf(typed)
    if (problem) return problem
    await host.storage.set('url', typed.trim().replace(/\/+$/, ''))
    await checkSetup()
    return null
  }

  async function setDefaults(): Promise<string> {
    await host.storage.remove('url')
    await host.storage.remove('behavior')
    for (const state of sessions.values()) state.decided = null
    await checkSetup()

    const said = `PNYX defaults: URL ${defaultUrl}, mode ${capitalized(DEFAULT_BEHAVIOR)}`
    if (!connection.token) return `${said}. The models stay as they are until the API key is set: ${SET_TOKEN}`
    if (shared.check.kind !== 'ok')
      return `${said}. The models stay as they are: PNYX is ${describeCheck(shared.check)}.`
    const proposal = proposeMap(await readLocals(), shared.models, options)
    if (!proposal) return `${said}. The models stay as they are: PNYX has none to propose.`
    await saveMap(proposal)
    return `${said}, the models PNYX proposes. The API key is unchanged.`
  }

  async function setBehavior(choice: string): Promise<string> {
    if (!isBehavior(choice)) return `Unknown behavior "${choice}". ${CHANGE_BEHAVIOR}`
    await host.storage.set('behavior', choice)
    shared.behavior = choice
    for (const state of sessions.values()) state.decided = null
    changed()
    return BEHAVIORS[choice]
  }

  /** Pauses every call to PNYX for `ms`, as a 429 asked, but never longer than `RETRY_MS`. */
  function limit(ms: number): void {
    shared.limitedUntil = clock.now() + Math.min(ms, RETRY_MS)
    changed()
  }

  /**
   * After a refusal, `/pnyx` asks PNYX again, so a token or a balance put right takes
   * effect without a new session. Otherwise it only reads.
   */
  async function checkAgainIfRefused(sessionID: string): Promise<void> {
    const state = sessionOf(sessionID)
    const isRefused = ['invalid-token', 'no-balance', 'forbidden', 'unreachable', 'rate-limited'].includes(
      shared.check.kind,
    )
    if (!isRefused && shared.limitedUntil === null && (!state.stopped || state.isStopFinal)) return
    await checkSetup()
    if (shared.check.kind === 'ok' && !state.isStopFinal) state.stopped = null
    changed(sessionID)
  }

  const projectsOff = async () => ((await host.storage.get('projectsOff')) as string[] | undefined) ?? []

  async function keepProjectOff(isOff: boolean): Promise<void> {
    const others = (await projectsOff()).filter(one => one !== host.project)
    await host.storage.set('projectsOff', isOff ? [...others, host.project] : others)
  }

  const folderOf = (project: string) => project.split(/[\\/]/).filter(Boolean).at(-1) ?? project

  /**
   * Each model OpenCode offers with its PNYX model, ordered as a request on `model` would choose
   * among them, so that PNYX gets the prices of the model a switch would run. A model a switch
   * moved to and its provider failed waits out its retry time, unless it is the model in use.
   */
  async function rowsFor(model: ModelRef): Promise<Row[]> {
    const isWaiting = (row: Row) =>
      (failedUntil.get(keyOf(row)) ?? -Infinity) > clock.now() && keyOf(row) !== keyOf(model)
    return localRows(await readLocals(), shared.models, options, shared.saved)
      .filter(row => !isWaiting(row))
      .sort(byChoice(model))
  }

  /**
   * The models a request declares, or null when this session sends nothing; none before the
   * first map is saved. Only its own provider's: OpenCode refuses a move to another provider's
   * model ("Model unavailable", run), so PNYX could only recommend what nobody follows;
   * `'no-provider'` when no model of that provider stands for a PNYX model.
   */
  async function declaredOf({ off, stopped }: SessionState, model: ModelRef): Promise<Row[] | 'no-provider' | null> {
    const { check, saved, models, limitedUntil } = shared
    if (off || stopped || limitedUntil !== null || !saved || (check.kind !== 'ok' && check.kind !== 'unreachable')) {
      return null
    }
    const ofProvider = (await rowsFor(model)).filter(row => row.providerID === model.providerID)
    if (ofProvider.length === 0) return 'no-provider'
    const declared = ofProvider.filter(
      row => check.kind !== 'ok' || models.some(one => one.supplier_string === row.pnyx.supplier_string),
    )
    return declared.length > 0 ? declared : null
  }

  async function count(state: SessionState, what: keyof Omit<Relays, 'lastError'> | null, error?: string) {
    state.relays = {
      ...state.relays,
      ...(what && { [what]: state.relays[what] + 1 }),
      lastError: error ?? state.relays.lastError,
    }
  }

  /**
   * Shows one request's outcome in the band until the next one. Only what changed behind
   * the user's back also gets a notice: ⇄ a switch made without asking, ▲ PNYX stopped.
   */
  function decided(sessionID: string, outcome: Omit<Outcome, 'at'>, notify?: '⇄' | '▲'): void {
    const latency = outcome.seconds === null ? '' : ` · ${outcome.seconds} s`
    if (notify) host.emit({ type: 'notice', sessionID, text: `${notify} ${outcome.text}${latency}` })
    sessionOf(sessionID).lastRequest = { ...outcome, at: clock.now() }
    changed(sessionID)
  }

  /** Counts what PNYX answered and shows any answer that decides nothing. */
  async function record(sessionID: string, relayed: Relayed, isLate: boolean, seconds: string): Promise<void> {
    const state = sessionOf(sessionID)
    const failed = isLate ? null : 'failed'

    switch (relayed.kind) {
      case 'recommended': {
        if (relayed.balance !== null) shared.balance = relayed.balance
        if (isLate)
          return decided(sessionID, {
            text: `Recommended ${relayed.tag ?? 'nothing'} too late · request unchanged`,
            seconds,
          })
        return count(state, 'recommended')
      }
      case 'too-large':
        decided(sessionID, { text: 'Skipped: the conversation is over 4 MB', seconds: null })
        return count(state, failed, 'a request over 4 MB was not sent')
      case 'stopped':
        decided(sessionID, { text: `Stopped for this session (${relayed.message})`, seconds }, '▲')
        state.stopped = relayed.message
        state.isStopFinal = relayed.isFinal
        state.isTokenStop = relayed.status === 401
        // A refused token or balance refuses every session: the next ones start refused, as after a start check.
        if (relayed.status === 401) shared.check = { kind: 'invalid-token', reason: relayed.message }
        if (relayed.status === 402) shared.check = { kind: 'no-balance', reason: relayed.message }
        return count(state, failed, relayed.message)
      case 'rate-limited':
        decided(sessionID, { text: 'Rate limited by PNYX · request unchanged', seconds })
        return limit(relayed.ms)
      case 'failed':
        decided(sessionID, { text: `Failed (${relayed.message}) · request unchanged`, seconds })
        return count(state, failed, relayed.message)
      case 'remote':
        if (relayed.balance !== null) shared.balance = relayed.balance
        return count(state, 'remote')
    }
  }

  /**
   * Asks the session's TUI whether this prompt moves to `pick`. The request waits for the
   * answer; a question left open closes after ASK_MS and keeps the model, and one that no
   * TUI shows within SEEN_MS is not asked at all.
   */
  async function askSwitch(sessionID: string, pick: string, from: string): Promise<Pressed | 'unanswered' | 'nobody'> {
    const state = sessionOf(sessionID)
    const id = `ask-${++asked}`
    const until = clock.now() + ASK_MS
    const isSeen = new Promise<true>(resolve => seen.set(id, () => resolve(true)))
    const pressed = new Promise<Pressed>(resolve => answering.set(id, resolve))
    state.asking = { id, sessionID, pick, from, until }
    host.emit({ type: 'ask', id, sessionID, pick, from, until })
    changed(sessionID)
    try {
      if (!(await Promise.race([isSeen, clock.sleep(SEEN_MS).then(() => false)]))) return 'nobody'
      const answer = await Promise.race([pressed, clock.sleep(until - clock.now()).then(() => null)])
      return answer ?? 'unanswered'
    } finally {
      answering.delete(id)
      seen.delete(id)
      state.asking = null
      changed(sessionID)
    }
  }

  /**
   * What a recommendation means for a request on `model`: the local model to move to, or the
   * words for the band when there is none. OpenCode moves a request only inside its own
   * provider, so a model of another one is only shown.
   */
  function pickOf(
    rows: readonly Row[],
    model: ModelRef,
    tag: string | null,
  ): { row: Row; pick: string; from: string } | { text: string } {
    const row = tag ? rowOfTag(rows, tag, model) : null
    if (!row) {
      const text = tag ? `Recommends ${tag}, which none of your models stands for` : 'Gave no recommendation'
      return { text: `${text} · request unchanged` }
    }
    const pick = row.label
    const from = locals.find(one => one.providerID === model.providerID && one.id === model.id)?.name ?? model.id
    if (row.providerID === model.providerID && row.id === model.id) return { text: `Confirms ${pick}` }
    if (row.providerID !== model.providerID)
      return { text: `Recommends ${pick} (${row.providerID}) · kept ${from}, another provider` }
    if (shared.behavior === 'observe') return { text: `Recommends ${pick}` }
    return { row, pick, from }
  }

  /**
   * The model this prompt goes on with, by the user's behavior; null keeps the one in use.
   * Decided once per prompt: the first answer holds for its other requests, since every
   * change of model pays a cache write. A late answer decides nothing.
   */
  async function chooseModel(
    sessionID: string,
    model: ModelRef,
    rows: readonly Row[],
    first: Answered | null,
  ): Promise<string | null> {
    if (first?.answer.kind !== 'recommended') return null
    const { answer, seconds } = first
    const picked = pickOf(rows, model, answer.tag)
    if ('text' in picked) {
      decided(sessionID, { text: picked.text, seconds })
      return null
    }
    const { row, pick, from } = picked
    const answered = shared.behavior === 'switch' ? 'yes' : await askSwitch(sessionID, pick, from)
    if (answered === 'yes') {
      decided(
        sessionID,
        { text: `Switched ${from} → ${pick}`, seconds },
        shared.behavior === 'switch' ? '⇄' : undefined,
      )
      return row.id
    }
    const why = { no: '', unanswered: ', ignored', nobody: ', nobody to ask' }[answered]
    decided(sessionID, { text: `Recommends ${pick} · kept ${from}${why}`, seconds })
    return null
  }

  /**
   * One model request of the agent loop, before OpenCode builds it: relays the conversation
   * and, on the first request of a prompt, decides its model. Returns the model the request
   * goes on with.
   */
  async function resolve({ sessionID, kind, model }: Resolve): Promise<ModelRef> {
    // Titles, compactions and `generate` are OpenCode's own requests, not the conversation's.
    // A PNYX model's request is PNYX's to route.
    if (kind !== 'primary' || model.providerID === PROVIDER_ID) return model
    await followToken(false)
    await meet(sessionID)
    const state = sessionOf(sessionID)
    const isSubagent = (await parentOf(sessionID)) !== null
    const isPromptStart = state.decided?.prompt !== state.prompt

    // A session with no model of its own runs on its last step's model: undo the mod's own move.
    if (isPromptStart && state.moved && model.id === state.moved.to && !(await host.session(sessionID)).hasModel) {
      model = { ...model, id: state.moved.from }
    }
    if (isPromptStart) state.moved = null

    const apply = (id: string | null): ModelRef => {
      if (!id || id === model.id) return model
      state.moved ??= { from: model.id, to: id }
      return { providerID: model.providerID, id }
    }

    // Remote mode asks PNYX in `request`, once OpenCode has built the request; what an earlier
    // request of this prompt decided holds for this one.
    if (shared.remote) {
      if (isPromptStart) state.decided = { prompt: state.prompt, model: null }
      return apply(state.decided?.model ?? null)
    }

    const declared = await declaredOf(state, model)
    if (declared === 'no-provider' && isPromptStart) {
      const text = `None of your ${model.providerID} models stands for a PNYX model · see /pnyx setup`
      decided(sessionID, { text, seconds: null })
    }
    // A prompt PNYX can no longer answer keeps the model its first answer chose.
    if (!declared || declared === 'no-provider') {
      if (isPromptStart) state.decided = { prompt: state.prompt, model: null }
      return apply(state.decided?.model ?? null)
    }

    const startedAt = clock.now()
    const sentAt = clock.elapsed()
    let isLate = false
    const sentWith = connection.token
    const relayed = (async (): Promise<Relayed> => {
      const messages = await host.conversation(sessionID)
      return relay(host.http, connection, declared, messages, await rootOf(sessionID))
    })()
      .catch(
        (error): Relayed => ({
          kind: 'failed',
          message: String(error).replaceAll(sentWith || '\0', '[token]'),
        }),
      )
      .then(async (answer): Promise<Answered> => {
        const seconds = ((clock.elapsed() - sentAt) / 1000).toFixed(1)
        await record(sessionID, answer, isLate, seconds)
        return { answer, seconds, token: sentWith }
      })
    pending.set(sessionID, { relayed, startedAt })

    // Only the prompt's first answer decides; a later step keeps that and is traced in the background.
    // A subagent's session is traced the same way, never waits and never decides.
    if (!isPromptStart) return apply(state.decided?.model ?? null)
    if (isSubagent) {
      state.decided = { prompt: state.prompt, model: null }
      return model
    }

    const first = await Promise.race([relayed, clock.sleep(WAIT_MS).then(() => null)])
    if (first === null) {
      isLate = true
      decided(sessionID, { text: `No answer within ${WAIT_MS / 1000} s · request unchanged`, seconds: null })
      await count(state, 'late')
    }
    const id = await chooseModel(sessionID, model, declared, first)
    state.decided = { prompt: state.prompt, model: id }
    return apply(id)
  }

  /** `experimental.step`: a step with `first` opens a new prompt in its session. */
  function step(sessionID: string, first: boolean): void {
    const state = sessionOf(sessionID)
    if (first) state.prompt++
  }

  /**
   * OpenCode's `retry` hook, before it retries a request its provider failed; OpenCode then calls
   * `resolve` again with the model the mod gave it (tested). When that model was the mod's move,
   * the retry and the prompt's later requests go back to the user's model, at once: the failed
   * model's limit is not the user's model's; the failed model is not declared again until its
   * retry time is over. A failure of the user's own model keeps OpenCode's decision, and a wait
   * of a minute or more is shown. OpenCode calls the hook only for a prompt's own requests, and
   * not for an error it does not retry (run).
   */
  function retry(
    sessionID: string,
    failed: ModelRef,
    error: { type?: string; retryAfterMs?: number },
    decision: RetryDecision,
  ): RetryDecision {
    const state = sessionOf(sessionID)
    const nameOf = (id: string) => locals.find(one => one.providerID === failed.providerID && one.id === id)?.name ?? id
    const reason = (error.type ?? 'error').replace(/^provider\./, '').replaceAll('-', ' ')
    const isMove = state.decided?.prompt === state.prompt && state.moved && failed.id === state.moved.to
    if (isMove && state.decided && state.moved && decision.retry) {
      failedUntil.set(keyOf(failed), clock.now() + Math.max(error.retryAfterMs ?? 0, decision.delay))
      state.decided = { ...state.decided, model: state.moved.from }
      decided(sessionID, {
        text: `${nameOf(failed.id)} failed (${reason}) · back to ${nameOf(state.moved.from)}`,
        seconds: null,
      })
      return { retry: true, delay: 0 }
    }
    if (decision.retry && decision.delay >= 60_000) {
      const wait =
        decision.delay >= 3_600_000
          ? `${Math.round(decision.delay / 3_600_000)} h`
          : `${Math.round(decision.delay / 60_000)} min`
      decided(sessionID, {
        text: `${nameOf(failed.id)} failed (${reason}) · OpenCode retries in ${wait}`,
        seconds: null,
      })
    }
    return decision
  }

  /** `session.step.started`: the request the last relay of its session was made for. */
  function stepStarted(sessionID: string, messageID: string, model: ModelRef, started: number): void {
    const relayed = pending.get(sessionID)
    pending.delete(sessionID)
    if (relayed) steps.set(messageID, { ...relayed, sessionID, model, started, firstToken: null })
    else
      steps.set(messageID, {
        relayed: Promise.resolve(NOTHING),
        startedAt: started,
        sessionID,
        model,
        started,
        firstToken: null,
        ...(shared.remote && { awaiting: true as const }),
      })
    sessionOf(sessionID).model = model.id
  }

  function firstToken(messageID: string, at: number): void {
    const step = steps.get(messageID)
    if (step) step.firstToken ??= at
  }

  /** `session.step.ended` or `session.step.failed`: the spend, at OpenCode's `cost`, and the trace's usage. */
  async function stepEnded(
    messageID: string,
    tokens: Tokens | null,
    at: number,
    isDone: boolean,
    cost: number | null = null,
  ): Promise<void> {
    const step = steps.get(messageID)
    if (!step) return
    steps.delete(messageID)
    const state = sessionOf(step.sessionID)
    const { answer, token = connection.token } = await step.relayed
    // A remote answer was counted at its exact cost when it came, and PNYX keeps its own usage.
    if (answer.kind === 'remote') return changed(step.sessionID)
    // PNYX's own models are counted at PNYX's charge, in `routed`.
    const isRouted = step.model.providerID === PROVIDER_ID
    if (isDone && cost !== null && !isRouted && (await parentOf(step.sessionID)) === null)
      await addSpend(state, step.model, cost)

    if (answer.kind !== 'recommended') return
    const error = await reportUsage(host.http, { ...connection, token }, answer.traceId, {
      tokens: isDone ? tokens : null,
      firstTokenMs: step.firstToken === null ? -1 : step.firstToken - step.started,
      totalMs: at - step.started,
    })
    if (typeof error === 'object' && error) limit(error.retryMs)
    else if (error) await count(state, 'failed', `usage update: ${error}`)
    changed(step.sessionID)
  }

  /**
   * `http.response` of a request to a PNYX model: what PNYX ran and charged, from its headers.
   * Every request counts in the spend, a title too: PNYX charges for it. Only the
   * conversation's own requests show on the band, a refused one too.
   */
  async function routed({
    sessionID,
    kind,
    model,
    status,
    headers,
  }: {
    sessionID: string
    kind: string
    model: ModelRef
    status: number
    headers: Readonly<Record<string, string>>
  }): Promise<void> {
    const balance = headerOf(headers, 'pnyx-budget-total-usd')
    if (balance) shared.balance = balance
    if (status < 200 || status >= 300) {
      if (status === 401) shared.check = { kind: 'invalid-token', reason: 'invalid token' }
      if (status === 402) shared.check = { kind: 'no-balance', reason: 'no budget' }
      if (kind !== 'primary') return changed()
      return decided(sessionID, { text: `PNYX refused it (HTTP ${status})`, seconds: null })
    }
    const cost = numberOf(headerOf(headers, 'pnyx-cost-usd') ?? headerOf(headers, 'request-cost-usd'))
    const state = sessionOf(sessionID)
    if (cost !== null && (await parentOf(sessionID)) === null) {
      await addSpend(state, model, cost)
      state.spend = { ...state.spend, routed: state.spend.routed + 1 }
    }
    if (kind !== 'primary') return changed(sessionID)
    const supplier = headerOf(headers, 'pnyx-trace-supplier')
    const ran = supplier ? printable(supplier).replace(/^external_/, '') : 'a model'
    // Four decimals, as the balance: one request often costs under a cent.
    const charged = cost === null ? '' : ` · $${cost.toFixed(4)}`
    decided(sessionID, { text: `PNYX ran ${ran}${charged}`, seconds: null })
  }

  /** Adds one main request to the session's spend, at what OpenCode says it cost, under its model's name. */
  async function addSpend(state: SessionState, model: ModelRef, cost: number): Promise<void> {
    const local = (await readLocals()).find(one => one.providerID === model.providerID && one.id === model.id)
    const label = local?.name ?? model.id
    state.spend = {
      ...state.spend,
      cost: state.spend.cost + cost,
      requests: { ...state.spend.requests, [label]: (state.spend.requests[label] ?? 0) + 1 },
    }
    changed()
  }

  /** Remote mode: hands a relay to the step it was made for, whether that step started already or not. */
  function attach(sessionID: string, relayed: Promise<Answered>): void {
    const waiting = [...steps.values()].reverse().find(step => step.sessionID === sessionID && step.awaiting)
    if (waiting) {
      waiting.relayed = relayed
      delete waiting.awaiting
      return
    }
    pending.set(sessionID, { relayed, startedAt: clock.now() })
  }

  /** Remote mode: the prompt each session last decided a local model for. */
  const decidedPrompt = new Map<string, number>()
  /** Remote mode: the prompt in which PNYX last failed a session's request; the rest of it goes on without asking. */
  const failedPrompt = new Map<string, number>()

  /**
   * Remote mode: what a local pick does. The request it came with is already built for the
   * model in use, so a switch holds from the prompt's next request.
   */
  function chooseLocal(sessionID: string, model: ModelRef, rows: readonly Row[], tag: string | null, seconds: string) {
    const state = sessionOf(sessionID)
    const picked = pickOf(rows, model, tag)
    if ('text' in picked) return decided(sessionID, { text: picked.text, seconds })
    const { row, pick, from } = picked

    const prompt = state.prompt
    const switched = (notify?: '⇄') => {
      if (state.decided?.prompt === prompt) state.decided = { prompt, model: row.id }
      decided(sessionID, { text: `Switched ${from} → ${pick} from the next request`, seconds }, notify)
    }
    if (shared.behavior === 'switch') return switched('⇄')
    // The request goes on while the question is open: the answer is for the next one.
    void askSwitch(sessionID, pick, from).then(answered => {
      if (answered === 'yes') return switched()
      const why = { no: '', unanswered: ', ignored', nobody: ', nobody to ask' }[answered]
      decided(sessionID, { text: `Recommends ${pick} · kept ${from}${why}`, seconds })
    })
  }

  /**
   * Remote mode, `http.request`: sends the request OpenCode built to PNYX. Resolves to PNYX's
   * answer when a remote model ran, so OpenCode uses it and calls no local model; null lets the
   * request go on to its provider.
   */
  async function request({ sessionID, kind, model, url, body }: Outgoing): Promise<Response | null> {
    if (!shared.remote || kind !== 'primary' || model.providerID === PROVIDER_ID) return null
    await followToken(false)
    await meet(sessionID)
    const state = sessionOf(sessionID)
    const { check, limitedUntil } = shared
    if (state.off || state.stopped || limitedUntil !== null || (check.kind !== 'ok' && check.kind !== 'unreachable'))
      return null
    // Each request waits up to REMOTE_WAIT_MS for PNYX: after one failure, the prompt's other steps do not wait again.
    if (failedPrompt.get(sessionID) === state.prompt) return null

    const path = formatPathOf(url)
    if (!path) {
      decided(sessionID, { text: `Not sent: PNYX takes no requests in ${model.providerID}'s format`, seconds: null })
      return null
    }
    const json = bodyOf(body)
    if (!json) return null

    const rows = await rowsFor(model)
    const isSubagent = (await parentOf(sessionID)) !== null
    const sentAt = clock.elapsed()
    const sentWith = connection.token
    const outcome = await askRemote(host.fetch!, connection, {
      path,
      body: json,
      rows,
      sessionID: await rootOf(sessionID),
    })
    const seconds = ((clock.elapsed() - sentAt) / 1000).toFixed(1)

    if (outcome.kind === 'remote') {
      const { traceId, cost, balance, supplier } = outcome
      const answer: Relayed = { kind: 'remote', traceId, cost, balance, supplier }
      attach(sessionID, Promise.resolve({ answer, seconds }))
      await record(sessionID, answer, false, seconds)
      if (!isSubagent && cost !== null) {
        state.spend = { ...state.spend, cost: state.spend.cost + cost, remote: state.spend.remote + 1 }
      }
      // Four decimals, as the balance: one remote answer often costs under a cent.
      const charged = cost === null ? '' : ` · $${cost.toFixed(4)}`
      decided(sessionID, { text: `Remote ${supplier ?? 'model'} answered${charged}`, seconds })
      return forOpenCode(outcome.response)
    }

    const { relayed } = outcome
    if (relayed.kind === 'failed') failedPrompt.set(sessionID, state.prompt)
    attach(sessionID, Promise.resolve({ answer: relayed, seconds, token: sentWith }))
    await record(sessionID, relayed, false, seconds)
    // Only the prompt's first answer decides, and a subagent's never does.
    if (relayed.kind === 'recommended' && !isSubagent && decidedPrompt.get(sessionID) !== state.prompt) {
      decidedPrompt.set(sessionID, state.prompt)
      chooseLocal(sessionID, model, rows, relayed.tag, seconds)
    }
    return null
  }

  const known = new Map<string, Promise<void>>()

  /** A session seen for the first time: off from the start when its project is kept off; a subagent's follows its parent. */
  function meet(sessionID: string): Promise<void> {
    let met = known.get(sessionID)
    if (!met) {
      met = (async () => {
        const parentID = await parentOf(sessionID)
        const state = sessionOf(sessionID)
        if (parentID) {
          await meet(parentID)
          state.off = sessionOf(parentID).off
        } else if ((await projectsOff()).includes(host.project)) state.off = 'project'
      })()
      known.set(sessionID, met)
    }
    return met
  }

  /** `session.created`: each new top-level session checks PNYX again, as each Claude Code session did at its start. */
  async function sessionCreated(sessionID: string, parentID: string | null): Promise<void> {
    if (!parents.has(sessionID)) parents.set(sessionID, parentID)
    await meet(sessionID)
    changed(sessionID)
    if (!parentID) await checkSetup()
  }

  function press(id: string, pressed: Pressed): void {
    answering.get(id)?.(pressed)
  }

  function snapshot(sessionID: string | null): Snapshot {
    const state = sessionID ? sessionOf(sessionID) : newSession()
    const now = clock.now()
    const line = routingLine(shared, state, now)
    const rows = localRows(locals, shared.models, options, shared.saved ?? {}, true)
    const candidates = candidatesOf(shared.models)
      .sort((a, b) => a.model_name.localeCompare(b.model_name))
      .map(({ supplier_string, model_name, live, max_model_len }) => ({
        supplier_string,
        model_name,
        live,
        max_model_len,
      }))
    return {
      version: host.versions.plugin,
      url: shared.url,
      keyState: !connection.token
        ? 'Missing'
        : shared.check.kind === 'invalid-token' || shared.check.kind === 'forbidden'
          ? 'Rejected'
          : 'Set',
      behavior: shared.behavior,
      line,
      model: state.model,
      spent: state.off || line.portal ? null : spentOf(state.spend),
      lastRequest: state.lastRequest,
      asking: state.asking && {
        id: state.asking.id,
        pick: state.asking.pick,
        from: state.asking.from,
        until: state.asking.until,
      },
      changes: shared.changes.map(describeChange),
      proposal: state.off ? null : shared.proposal,
      saved: shared.saved,
      locals: locals.map(local => {
        const row = rows.find(one => keyOf(one) === keyOf(local))
        const isChosen = shared.saved !== null && Object.hasOwn(shared.saved, keyOf(local))
        return {
          key: keyOf(local),
          providerID: local.providerID,
          label: local.name,
          pnyx: row?.pnyx ?? null,
          source: row?.source ?? (isChosen ? 'chosen' : null),
        }
      }),
      candidates,
      checkText: describeCheck(shared.check),
      isOff: state.off !== null,
    }
  }

  /** `/pnyx`: the band's own words, one fact a line, each missing piece with what to do. */
  async function describeStatus(sessionID: string): Promise<string> {
    const state = sessionOf(sessionID)
    const { facts, balance, command, portal } = routingLine(shared, state, clock.now())
    const { keyState } = snapshot(sessionID)
    const last = state.lastRequest
    const spent = spentOf(state.spend)
    return [
      `PNYX v${host.versions.plugin} · ${connection.url}`,
      ['Status: ' + facts.join(' · '), ...(command ? [command] : []), ...(portal ? [PORTAL] : [])].join(' · '),
      `API key: ${keyState}${keyState === 'Set' ? '' : ` · ${SET_TOKEN}`}`,
      `Mode: ${capitalized(shared.behavior)}`,
      ...(balance ? [`Balance: $${balance}`] : []),
      ...(shared.saved ? [] : ['Models: none yet · /pnyx setup']),
      [
        `Requests: ${state.relays.recommended} recommended`,
        ...(shared.remote ? [`${state.relays.remote} remote`] : []),
        `${state.relays.late} late · ${state.relays.failed} failed`,
      ].join(' · '),
      ...(last
        ? [
            [
              `Last: ${last.text}`,
              ...(last.seconds !== null ? [`${last.seconds} s`] : []),
              ago(clock.now() - last.at),
            ].join(' · '),
          ]
        : []),
      ...(spent
        ? [
            `Spent: ${spent} (${[
              "OpenCode's cost",
              ...(shared.remote ? ['remote at its charge'] : []),
              ...(state.spend.routed ? ["PNYX's models at PNYX's charge"] : []),
            ].join(', ')})`,
          ]
        : []),
      ...(state.relays.lastError ? [`Last error: ${state.relays.lastError}`] : []),
      '/pnyx setup · /pnyx models · /pnyx balance',
    ].join('\n')
  }

  async function describeBalance(): Promise<string> {
    if (!connection.token) return `PNYX balance not read: there is no token. To set it, run ${SET_TOKEN}.`
    const balance = await fetchBalance(host.http, connection)
    const usd = (value: number) => value.toFixed(4)
    switch (balance.kind) {
      case 'read':
        return `PNYX balance: USD ${usd(balance.total)} (plan ${usd(balance.plan)}, credit ${usd(balance.credit)}) · ${PORTAL}`
      case 'refused':
        return `PNYX balance not read: ${balance.reason} · ${PORTAL}`
      case 'busy':
        return `PNYX balance not read: ${balance.reason}, try again in a moment`
      case 'failed':
        return `Could not read the PNYX balance (${balance.reason})`
    }
  }

  async function describeModels(): Promise<string> {
    if (!shared.saved) return 'No PNYX models chosen yet. Choose them with /pnyx setup'
    const rows = localRows(await readLocals(), shared.models, options, shared.saved)
    const how: Record<Source, string> = { option: ' (option)', chosen: '', name: ' (same name)', suggested: '' }
    const lines = rows.map(row => `${row.label} (${row.providerID}) → ${row.pnyx.model_name}${how[row.source]}`)
    return [
      `PNYX models, for each of your models:`,
      ...(lines.length > 0 ? lines : ['none']),
      'Change them with /pnyx setup',
    ].join('\n')
  }

  /** `/pnyx …` as typed; the TUI opens its own dialogs for `setup` and a bare `mode`. */
  async function command(sessionID: string, args: string): Promise<string> {
    await followToken(true)
    const [word = '', choice] = args.trim().split(/\s+/)
    const state = sessionOf(sessionID)
    switch (word) {
      case 'models':
        return describeModels()
      case 'balance':
        return describeBalance()
      case 'mode':
        return choice ? setBehavior(choice) : `Mode: ${shared.behavior}. ${CHANGE_BEHAVIOR}`
      case 'setup':
        return choice === 'defaults' ? setDefaults() : 'Open the PNYX setup with /pnyx setup in the TUI.'
      case 'off':
        if (choice === 'project') {
          await keepProjectOff(true)
          state.off = 'project'
          changed(sessionID)
          return `PNYX is off for ${folderOf(host.project)}, now and in later sessions. /pnyx on project undoes it.`
        }
        state.off = 'session'
        changed(sessionID)
        return 'PNYX is off for this session: no conversation goes to PNYX. /pnyx on sends again.'
      case 'on': {
        if (choice === 'project') await keepProjectOff(false)
        state.off = null
        await checkAgainIfRefused(sessionID)
        changed(sessionID)
        if (choice === 'project') return `PNYX is on again for ${folderOf(host.project)}.`
        return (await projectsOff()).includes(host.project)
          ? `PNYX is on for this session; ${folderOf(host.project)} stays off for later ones.`
          : 'PNYX is on for this session.'
      }
      default:
        await checkAgainIfRefused(sessionID)
        return describeStatus(sessionID)
    }
  }

  async function tokenNow(): Promise<string> {
    try {
      return (await host.token()).trim()
    } catch (error) {
      host.log(`The PNYX token could not be read, the last one stays: ${error}`)
      return connection.token
    }
  }

  let restarting: Promise<void> | null = null

  /** One start at a time: the plugin's own, and the ones a new token sets off. */
  function restart(token?: string): Promise<void> {
    restarting ??= start(token).finally(() => (restarting = null))
    return restarting
  }

  /** The token the last start that ran to its end checked; null while none did. */
  let checkedFor: string | null = null

  /**
   * A token set, changed or removed with `opencode auth login` is checked at the next call,
   * with no restart. Only `/pnyx` waits for the check: a prompt or the band never does.
   */
  async function followToken(wait: boolean): Promise<void> {
    const now = await tokenNow()
    if (!restarting && now === checkedFor) return
    const checked = restart(now).then(
      () => {
        // Sessions a refused token stopped go on with the new one.
        if (shared.check.kind !== 'ok') return
        for (const state of sessions.values()) if (state.isTokenStop) state.stopped = null
      },
      error => host.log(`check failed: ${error}`),
    )
    if (wait) await checked
  }

  /** Checks PNYX, then its health every minute, and ends a 429 pause when it is over. */
  async function start(known?: string): Promise<void> {
    const token = known ?? (await tokenNow())
    connection.token = token
    checkedFor = null
    // Until PNYX answers for this token, nothing goes to it with the old check.
    const check: Check = token ? { kind: 'checking' } : { kind: 'no-token' }
    if (shared.check.kind !== check.kind) {
      shared.check = check
      changed()
    }
    stopTimers.forEach(stop => stop())
    modelsTriedAt = -Infinity
    stopTimers = [
      clock.every(TICK_MS, () => {
        if (shared.limitedUntil === null || clock.now() < shared.limitedUntil) return
        shared.limitedUntil = null
        changed()
        if (shared.check.kind === 'rate-limited') void checkSetup().catch(error => host.log(`check: ${error}`))
      }),
    ]
    if (connection.token) {
      stopTimers.push(
        clock.every(HEALTH_EVERY_MS, () => {
          void (async () => {
            // Only /healthz, which carries no token: every call with the token counts against its limit.
            const down = await checkHealth(host.http, connection)
            if (down !== shared.down) changed()
            shared.down = down
            // A start check that found PNYX unreachable reads the models again once PNYX answers, at most every RETRY_MS.
            const now = clock.now()
            if (!down && shared.check.kind === 'unreachable' && now - modelsTriedAt >= RETRY_MS) {
              modelsTriedAt = now
              await checkSetup()
            }
          })().catch(error => host.log(`health check failed: ${error}`))
        }),
      )
    }
    await checkSetup()
    checkedFor = token
  }

  return {
    start: restart,
    stop: () => stopTimers.forEach(stop => stop()),
    resolve,
    request,
    routed,
    step,
    stepStarted,
    retry,
    firstToken,
    stepEnded,
    sessionCreated,
    snapshot,
    command,
    setUrl,
    saveMap,
    setBehavior,
    keepChanges,
    refreshLocals,
    notNow: () => {
      offering = false
      shared.proposal = null
      changed()
    },
    press,
    seen: (id: string) => seen.get(id)?.(),
    /** For tests: the state of the plugin and of one session. */
    inspect: (sessionID: string) => ({ shared, session: sessionOf(sessionID) }),
  }
}

export type Core = ReturnType<typeof createCore>

const NOTHING: Answered = { answer: { kind: 'failed', message: 'not relayed' }, seconds: '0.0' }
