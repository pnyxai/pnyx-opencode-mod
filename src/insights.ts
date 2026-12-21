import type { Check, Failure, Model, RouterModel } from './types'
import { headerOf, parse, printable, retryAfterMs, send } from './http'
import type { Connection, Http } from './http'

/** PNYX's message in a refusal, or `otherwise` when it sent none. */
const reasonOf = (text: string, otherwise: string) => {
  const message = parse(text)?.message
  return typeof message === 'string' && message ? printable(message) : otherwise
}

type Read = { body: unknown; headers: Readonly<Record<string, string>> } | { failure: Failure }

async function get(http: Http, connection: Connection, path: string): Promise<Read> {
  const answer = await send(http, connection, path)

  if ('error' in answer) return { failure: { kind: 'unreachable', reason: answer.error } }
  if (answer.status === 401)
    return { failure: { kind: 'invalid-token', reason: reasonOf(answer.text, 'invalid token') } }
  if (answer.status === 402) return { failure: { kind: 'no-balance', reason: reasonOf(answer.text, 'no budget') } }
  if (answer.status === 403) return { failure: { kind: 'forbidden' } }
  if (answer.status === 429) return { failure: { kind: 'rate-limited', ms: retryAfterMs(answer.headers) } }
  if (answer.status !== 200) return { failure: { kind: 'unreachable', reason: `HTTP ${answer.status}` } }

  try {
    return { body: JSON.parse(answer.text), headers: answer.headers }
  } catch {
    return { failure: { kind: 'unreachable', reason: 'unexpected answer' } }
  }
}

type Models = { check: Check; models: Model[]; balance: string | null }

export async function fetchModels(http: Http, connection: Connection): Promise<Models> {
  const answer = await get(http, connection, '/insights/models?service=text-generation')

  if ('failure' in answer) return { check: answer.failure, models: [], balance: null }
  if (!Array.isArray(answer.body)) {
    return { check: { kind: 'unreachable', reason: 'unexpected answer' }, models: [], balance: null }
  }

  const models = (answer.body as Model[]).map(({ model_name, supplier_string, max_model_len, live }) => ({
    model_name,
    supplier_string,
    max_model_len,
    live,
  }))

  const balance = headerOf(answer.headers, 'pnyx-budget-total-usd')

  return { check: { kind: 'ok' }, models, balance: balance ?? null }
}

/**
 * The models PNYX routes for the token, which PNYX neither charges for nor traces; why not, when
 * it did not answer them.
 */
export async function fetchRouterModels(
  http: Http,
  connection: Connection,
): Promise<{ models: RouterModel[] } | { error: string }> {
  const answer = await get(http, connection, '/relay/text-generation/v1/models')

  if ('failure' in answer) return { error: 'reason' in answer.failure ? answer.failure.reason : answer.failure.kind }
  const data = (answer.body as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) return { error: 'unexpected answer' }

  const models = data
    .filter((one): one is { id: string; max_model_len?: unknown } => typeof one?.id === 'string' && one.id !== '')
    .map(({ id, max_model_len }) => ({
      id,
      maxModelLen: typeof max_model_len === 'number' && max_model_len > 0 ? max_model_len : null,
    }))
  return { models }
}

/** Null while PNYX's `/healthz` answers 200, else why not. Sent with no token. */
export async function checkHealth(http: Http, { url, agent }: Connection): Promise<string | null> {
  const answer = await send(http, { url, token: '', agent }, '/healthz')

  if ('error' in answer) return answer.error
  return answer.status === 200 ? null : `HTTP ${answer.status}`
}

export type Balance =
  | { kind: 'read'; total: number; plan: number; credit: number }
  | { kind: 'refused'; reason: string }
  | { kind: 'busy'; reason: string }
  | { kind: 'failed'; reason: string }

/** The user's balance from `/consumption/budget`, which PNYX does not charge for. */
export async function fetchBalance(http: Http, connection: Connection): Promise<Balance> {
  const answer = await send(http, connection, '/consumption/budget')

  if ('error' in answer) return { kind: 'failed', reason: answer.error }
  if (answer.status === 401 || answer.status === 402)
    return { kind: 'refused', reason: reasonOf(answer.text, `HTTP ${answer.status}`) }
  if (answer.status === 429) return { kind: 'busy', reason: reasonOf(answer.text, 'too many requests') }
  if (answer.status !== 200) return { kind: 'failed', reason: `HTTP ${answer.status}` }

  const budget = ((parse(answer.text)?.data as { budget?: Record<string, unknown> } | undefined)?.budget ??
    {}) as Record<string, unknown>
  const [total, plan, credit] = ['total_usd', 'plan_balance_usd', 'credit_balance_usd'].map(name =>
    Number(budget[name] ?? NaN),
  )
  if (![total, plan, credit].every(Number.isFinite)) return { kind: 'failed', reason: 'unexpected answer' }

  return { kind: 'read', total: total!, plan: plan!, credit: credit! }
}
