/**
 * Remote mode: PNYX may run a model of the token's routing profile itself (a remote model)
 * and stream its answer, instead of recommending one of the models OpenCode runs (a local
 * model). The mod sends OpenCode's own request to PNYX, in the provider's format, and either
 * hands PNYX's answer to OpenCode or lets the request go on to its provider.
 */
import { parse, printable } from './http'
import type { Connection } from './http'
import { suppliersOf } from './map'
import type { Row } from './map'
import { redactedDeep } from './redact'
import { readAnswer } from './trace'
import type { Relayed } from './trace'

/** PNYX's default limit for a request body. */
const MAX_BODY_BYTES = 4 * 1024 * 1024

/** How long the mod waits for PNYX to start answering; after that the request goes on locally. */
export const REMOTE_WAIT_MS = 20_000

/** The request formats PNYX takes, by the end of the provider's path. */
export const FORMAT_PATHS = ['/v1/messages', '/v1/chat/completions', '/v1/responses'] as const

/** Where a request in `url`'s format goes on PNYX, or null when PNYX does not take that format. */
export function formatPathOf(url: string): string | null {
  let pathname: string
  try {
    pathname = new URL(url).pathname.replace(/\/+$/, '')
  } catch {
    return null
  }
  const path = FORMAT_PATHS.find(one => pathname.endsWith(one))
  return path ? `/relay/text-generation${path}` : null
}

/** What PNYX did with one request in remote mode. */
export type RemoteOutcome =
  /** A remote model answered; `response` is its answer, in the request's own format. */
  | {
      kind: 'remote'
      response: Response
      traceId: string | null
      cost: number | null
      balance: string | null
      supplier: string | null
    }
  /** No remote model ran: PNYX recommended a local model, refused, or failed. */
  | { kind: 'local'; relayed: Relayed }

export type Fetch = (url: string, init: RequestInit) => Promise<Response>

export type RemoteRequest = {
  /** The PNYX path for the request's format, from `formatPathOf`. */
  path: string
  /** The request body OpenCode built for its provider, as JSON. */
  body: Record<string, unknown>
  rows: readonly Row[]
  /** The root session, which names the conversation to PNYX. */
  sessionID: string
  timeoutMs?: number
}

const scrub = (text: string, token: string) => (token ? text.replaceAll(token, '[token]') : text)

/** A header's number, or null when it has none. */
export const numberOf = (value: string | undefined) => {
  if (value === undefined) return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/**
 * Sends OpenCode's request to PNYX with every local model declared and no allow list, so the
 * routing profile may pick a remote model. Only the PNYX token goes with it: the provider's
 * own key and headers stay in OpenCode, and secrets in the content are redacted.
 */
export async function askRemote(fetch: Fetch, current: Connection, request: RemoteRequest): Promise<RemoteOutcome> {
  // The token this request goes with, kept out of its answer even if a login changes it meanwhile.
  const connection = { ...current }
  const { path, rows, sessionID, timeoutMs = REMOTE_WAIT_MS } = request
  const body = JSON.stringify(redactedDeep({ ...request.body, model: 'PNYX/router' }, [connection.token]))
  if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) return { kind: 'local', relayed: { kind: 'too-large' } }

  const suppliers = suppliersOf(rows)
  const headers: Record<string, string> = {
    Authorization: `Bearer ${connection.token}`,
    'Content-Type': 'application/json',
    'Pnyx-Sidecar-Request': 'true',
    // Left out with no local model, as Iris Sidecar does.
    ...(suppliers && { 'Pnyx-Local-Suppliers': suppliers }),
    'x-claude-code-session-id': sessionID,
    ...(connection.agent && { 'User-Agent': connection.agent }),
  }

  // The timeout stops waiting for PNYX to start answering, never a remote answer under way.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response: Response
  try {
    response = await fetch(`${connection.url}${path}`, {
      method: 'POST',
      headers,
      body,
      signal: controller.signal,
      redirect: 'manual',
    })
  } catch (error) {
    const message = controller.signal.aborted
      ? `no answer within ${timeoutMs / 1000} s`
      : scrub(error instanceof Error ? error.message : String(error), connection.token)
    return { kind: 'local', relayed: { kind: 'failed', message } }
  } finally {
    clearTimeout(timer)
  }

  const header = (name: string) => response.headers.get(name) ?? undefined
  // As Iris Sidecar reads it: `true`, in any case, is a local model; anything else, or no header, is PNYX's answer.
  const isLocal = header('pnyx-local-request')?.trim().toLowerCase() === 'true'
  if (response.ok && !isLocal) {
    return {
      kind: 'remote',
      response,
      traceId: header('pnyx-trace-router') ?? null,
      cost: numberOf(header('pnyx-cost-usd') ?? header('request-cost-usd')),
      balance: header('pnyx-budget-total-usd') ?? null,
      supplier: header('pnyx-trace-supplier') ? printable(header('pnyx-trace-supplier')!) : null,
    }
  }

  const text = scrub(await response.text().catch(() => ''), connection.token)
  const plain = Object.fromEntries([...response.headers].map(([key, value]) => [key.toLowerCase(), value]))
  // A local pick answers 200 like any other; readAnswer takes it from there.
  return { kind: 'local', relayed: readAnswer({ status: isLocal ? 200 : response.status, headers: plain, text }) }
}

/** A remote answer for OpenCode: PNYX's body and status, with only the headers that describe the body. */
export function forOpenCode(response: Response): Response {
  const kept = ['content-type', 'content-encoding', 'cache-control']
  const headers = new Headers()
  for (const name of kept) {
    const value = response.headers.get(name)
    if (value) headers.set(name, value)
  }
  return new Response(response.body, { status: response.status, headers })
}

/** The JSON body of a request, or null when it is not a JSON object. */
export function bodyOf(text: string): Record<string, unknown> | null {
  return parse(text)
}
