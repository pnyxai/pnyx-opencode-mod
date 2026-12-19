const TIMEOUT_MS = 10_000

/** `agent`: the `User-Agent` of every request, with the plugin's version and OpenCode's. */
export type Connection = { url: string; token: string; agent?: string }

export type Answer = { status: number; headers: Readonly<Record<string, string>>; text: string } | { error: string }

/** What `send` needs to make one request; `fetchHttp` in OpenCode, a fake in tests. Rejects on a network error. */
export type Http = (
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; timeoutMs: number },
) => Promise<{ status: number; headers: Record<string, string>; text: string }>

/** The runtime's `fetch`: no redirect is followed, so the token never goes where a redirect points. */
export const fetchHttp: Http = async (url, { method, headers, body, timeoutMs }) => {
  const response = await fetch(url, {
    method,
    headers,
    body,
    // PNYX redirects some paths to plain HTTP: the token must never follow.
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  })
  return { status: response.status, headers: Object.fromEntries(response.headers), text: await response.text() }
}

type Post = { headers?: Record<string, string>; body: string }

/** A response header, whatever its case. */
export const headerOf = (headers: Readonly<Record<string, string>>, name: string) =>
  Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]

/** How long PNYX asks to wait after a 429: its `Retry-After` in seconds, a minute without one. */
export function retryAfterMs(headers: Readonly<Record<string, string>>): number {
  const seconds = Number(headerOf(headers, 'retry-after'))
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : 60) * 1000
}

/** One request to PNYX, a POST when there is something to post. Never rejects. */
export async function send(http: Http, { url, token, agent }: Connection, path: string, post?: Post): Promise<Answer> {
  try {
    const answer = await http(`${url}${path}`, {
      method: post ? 'POST' : 'GET',
      headers: {
        ...(post && { 'Content-Type': 'application/json', ...post.headers }),
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(agent && { 'User-Agent': agent }),
      },
      ...(post && { body: post.body }),
      timeoutMs: TIMEOUT_MS,
    })
    // A gateway that echoes the token back never gets it drawn on screen.
    return token ? { ...answer, text: answer.text.replaceAll(token, '[token]') } : answer
  } catch (error) {
    const message = String(error)
    return { error: printable(plainOf(token ? message.replaceAll(token, '[token]') : message)) }
  }
}

/**
 * Text from the server, fit for the band: no terminal escapes or control characters, one line,
 * at most `PRINTABLE_LENGTH` characters. Whatever a gateway sends is drawn as plain words.
 */
export function printable(text: string): string {
  const flat = text
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)?/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return flat.length > PRINTABLE_LENGTH ? `${flat.slice(0, PRINTABLE_LENGTH - 1)}…` : flat
}

const PRINTABLE_LENGTH = 120

/** A network error as a person would say it, without the runtime's wrapping. */
function plainOf(message: string): string {
  const reason = message.replace(/^(\w*Error: )+/, '')
  const notFound = /ENOTFOUND (\S+)/.exec(reason)
  if (notFound) return `${notFound[1]} not found`
  if (reason.includes('ECONNREFUSED') || /Unable to connect/i.test(reason)) return 'connection refused'
  if (reason.includes('ETIMEDOUT') || /timed? ?out/i.test(reason)) return 'timed out'
  if (reason.includes('ECONNRESET')) return 'connection reset'
  return reason
}

export function parse(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

/** PNYX's `message` in an error answer, or the start of the answer. */
export function messageOf(text: string): string {
  return printable(String(parse(text)?.message ?? text))
}
