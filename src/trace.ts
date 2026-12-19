import type { Family, MappedModel } from './types'
import { headerOf, messageOf, parse, printable, retryAfterMs, send } from './http'
import { formatPrice, priceOf, ROW_MODELS } from './prices'
import { redactedDeep } from './redact'
import type { Answer, Connection, Http } from './http'

/** PNYX's default limit for a request body. */
const MAX_BODY_BYTES = 4 * 1024 * 1024
const SIDECAR = { 'Pnyx-Sidecar-Request': 'true' }

/** A mapped model and the row it fills. */
export type Declared = { family: Family; model: MappedModel }

export type Relayed =
  /** `tag` is the recommended model, as `supplier_string` without `external_`. */
  | { kind: 'recommended'; traceId: string; tag: string | null; balance: string | null }
  /** PNYX's limit for the token is used up; `ms` is how long it asked to wait. */
  | { kind: 'rate-limited'; ms: number }
  | { kind: 'too-large' }
  /**
   * No relay can work in this session: token, profile, balance, or PNYX charged another model.
   * `isFinal`: nothing the mod can check shows it fixed, so only a new session sends again.
   * `status`: a 401 or a 402, which every other session would get too.
   */
  | { kind: 'stopped'; message: string; isFinal: boolean; status?: 401 | 402 }
  | { kind: 'failed'; message: string }
  /**
   * Remote mode only: a remote model of the routing profile answered, so nothing ran locally.
   * `cost` is `Pnyx-Cost-Usd`, the exact charge; `supplier` is `Pnyx-Trace-Supplier`.
   */
  | { kind: 'remote'; traceId: string | null; cost: number | null; balance: string | null; supplier: string | null }

/** The parts of OpenCode's stored session messages (`SessionMessage.Info`) the payload is built from. */
export type Stored =
  | { type: 'user'; text: string; files?: readonly { name?: string; source?: { type: string; uri?: string } }[] }
  | { type: 'synthetic' | 'skill' | 'system'; text: string }
  | { type: 'shell'; command: string; output?: { output?: string }; metadata?: Record<string, unknown> }
  | { type: 'assistant'; content: readonly AssistantPart[]; tokens?: Tokens }
  | { type: 'compaction'; status: string; summary?: string }
  | { type: 'agent-switched' | 'model-switched' | 'location-switched' | 'idle' }

type AssistantPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | {
      type: 'tool'
      id: string
      name: string
      state: {
        status: string
        input?: unknown
        content?: readonly ({ type: 'text'; text: string } | { type: 'file' })[]
      }
    }

/** OpenCode's token count for one step. */
export type Tokens = { input: number; output: number; reasoning?: number; cache: { read: number; write: number } }

type Block = Record<string, unknown>
type Message = { role: 'user' | 'assistant'; content: string | Block[] }

export const nameOf = (model: Pick<MappedModel, 'supplier_string'>) => model.supplier_string.replace(/^external_/, '')

/**
 * One stored message as the Anthropic Messages API would carry it, the way OpenCode turns
 * its history into a model request. OpenCode's own notices (system updates, agent, model and
 * folder switches) are not the conversation and stay out, as do reasoning blocks.
 */
function toMessages(message: Stored): Message[] {
  switch (message.type) {
    case 'user': {
      const files = (message.files ?? []).map(
        file => `Attached file: ${file.name ?? (file.source?.type === 'uri' ? file.source.uri : 'inline attachment')}`,
      )
      const text = [message.text, ...files].filter(Boolean).join('\n')
      return text ? [{ role: 'user', content: text }] : []
    }
    case 'synthetic':
    case 'skill':
      return message.text ? [{ role: 'user', content: message.text }] : []
    case 'shell':
      if (message.metadata?.background === true) return []
      return [
        {
          role: 'user',
          content: `The following shell command was executed by the user:\n\nCommand:\n${message.command}\n\nOutput:\n${message.output?.output ?? ''}`,
        },
      ]
    case 'assistant': {
      const blocks: Block[] = []
      const results: Block[] = []
      for (const part of message.content) {
        if (part.type === 'text' && part.text) blocks.push({ type: 'text', text: part.text })
        if (part.type !== 'tool') continue
        blocks.push({ type: 'tool_use', id: part.id, name: part.name, input: part.state.input ?? {} })
        const text = (part.state.content ?? []).map(item => (item.type === 'text' ? item.text : '[file]')).join('\n')
        if (part.state.status === 'completed' || part.state.status === 'error') {
          results.push({
            type: 'tool_result',
            tool_use_id: part.id,
            content: text,
            ...(part.state.status === 'error' && { is_error: true }),
          })
        }
      }
      return [
        ...(blocks.length > 0 ? [{ role: 'assistant' as const, content: blocks }] : []),
        ...(results.length > 0 ? [{ role: 'user' as const, content: results }] : []),
      ]
    }
    case 'compaction':
      return message.status === 'completed' && message.summary ? [{ role: 'user', content: message.summary }] : []
    default:
      return []
  }
}

/**
 * The only place that decides what PNYX receives of a request: the session's conversation,
 * with OpenCode's own notices left out and secrets redacted (`redact.ts`), since PNYX keeps
 * it with its trace.
 */
export function buildPayload(messages: readonly Stored[], known: readonly string[]): string {
  const conversation = messages.flatMap(toMessages).map(message => ({
    ...message,
    content: redactedDeep(message.content, known),
  }))
  return JSON.stringify({ model: 'PNYX/router', messages: conversation })
}

/** The input of the session's last answer, as its context length; 0 before the first. */
export function contextTokensOf(messages: readonly Stored[]): number {
  const last = messages.findLast(
    (message): message is Extract<Stored, { type: 'assistant' }> =>
      message.type === 'assistant' && message.tokens !== undefined,
  )
  return last?.tokens ? last.tokens.input + last.tokens.cache.read + last.tokens.cache.write : 0
}

export function readAnswer(answer: Answer): Relayed {
  if ('error' in answer) return { kind: 'failed', message: answer.error }

  const { status, text } = answer
  const header = (name: string) => headerOf(answer.headers, name)

  if (status === 200) {
    const traceId = header('pnyx-trace-router')

    if (header('pnyx-local-request')?.trim().toLowerCase() !== 'true') {
      return { kind: 'stopped', message: 'PNYX ran another model and charged for it', isFinal: true }
    }
    if (!traceId) return { kind: 'failed', message: 'PNYX sent no trace id' }

    const tag = (parse(text)?.relay_data as { model_tag?: unknown } | undefined)?.model_tag

    const balance = header('pnyx-budget-total-usd') ?? null
    return { kind: 'recommended', traceId, tag: typeof tag === 'string' ? printable(tag) : null, balance }
  }

  if (status === 429) return { kind: 'rate-limited', ms: retryAfterMs(answer.headers) }

  const message = messageOf(text)

  if (status === 401 || status === 402) return { kind: 'stopped', message, isFinal: false, status }
  if (status === 403 || message.includes('Service not configured')) return { kind: 'stopped', message, isFinal: true }

  return { kind: 'failed', message: `HTTP ${status}: ${message}` }
}

/** Declares `rows` and asks PNYX which one it recommends for this request. */
export async function relay(
  http: Http,
  connection: Connection,
  rows: readonly Declared[],
  messages: readonly Stored[],
  sessionID: string,
): Promise<Relayed> {
  const body = buildPayload(messages, [connection.token])

  if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) return { kind: 'too-large' }

  // The last answer's input stands for this request's size; a fresh session has none yet.
  const tokens = contextTokensOf(messages)
  const headers = {
    ...SIDECAR,
    'Pnyx-Local-Suppliers': rows
      .map(
        ({ family, model }) =>
          `${nameOf(model)};${model.max_model_len};${formatPrice(priceOf(ROW_MODELS[family], tokens))}`,
      )
      .join(','),
    'Pnyx-Supplier-Allow': rows.map(({ model }) => nameOf(model)).join(','),
    'x-claude-code-session-id': sessionID,
  }

  return readAnswer(await send(http, connection, '/relay/text-generation/v1/messages', { headers, body }))
}

export type Measured = { tokens: Tokens | null; firstTokenMs: number; totalMs: number }

/** Resolves to what went wrong, how long a 429 asked to wait, or `null`. */
export async function reportUsage(
  http: Http,
  connection: Connection,
  traceId: string,
  { tokens, firstTokenMs, totalMs }: Measured,
): Promise<string | { retryMs: number } | null> {
  const body = JSON.stringify({
    prompt_tokens: tokens ? tokens.input + tokens.cache.read + tokens.cache.write : -1,
    completion_tokens: tokens?.output ?? -1,
    cached_tokens: tokens?.cache.read ?? -1,
    cache_creation_tokens: tokens?.cache.write ?? -1,
    time_to_first_token_ms: firstTokenMs,
    total_generation_time_ms: totalMs,
    // Without usage the mod cannot tell a failure from the user interrupting.
    ...(tokens && { status_code: 200 }),
  })
  const answer = await send(http, connection, `/traces/${encodeURIComponent(traceId)}/update-usage`, {
    headers: SIDECAR,
    body,
  })

  if ('error' in answer) return answer.error
  if (answer.status === 429) return { retryMs: retryAfterMs(answer.headers) }

  return answer.status === 200 ? null : `HTTP ${answer.status}: ${messageOf(answer.text)}`
}
