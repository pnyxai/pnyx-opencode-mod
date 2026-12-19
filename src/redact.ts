const REDACTED = '[redacted]'

/** Secrets with a shape of their own: provider keys and tokens, JWTs and private key blocks. */
const SHAPED = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{40,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{35}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
]

/** A value given to a name that says it is secret, as in `DB_PASSWORD: "…"`; the name and the quotes stay. */
const ASSIGNED =
  /\b([A-Za-z_]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)[A-Za-z_]*)(["']?\s*[=:]\s*)(?:"([^"\n]{6,})"|'([^'\n]{6,})'|[^\s"']{6,})/gi

/** An `Authorization` header's credentials, after its scheme if it names one. */
const AUTHORIZATION = /\b(Authorization["']?\s*[=:]\s*["']?(?:(?:Bearer|Basic|Token)\s+)?)[^\s"'[]{6,}/gi

/** A bearer token anywhere else, whatever its shape. */
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi

/** `text` with every secret it shows, and each of `known`, replaced by `[redacted]`. */
export function redacted(text: string, known: readonly string[]): string {
  let out = known.reduce((left, secret) => (secret ? left.replaceAll(secret, REDACTED) : left), text)
  for (const shape of SHAPED) out = out.replace(shape, REDACTED)
  out = out.replace(AUTHORIZATION, `$1${REDACTED}`).replace(BEARER, `$1${REDACTED}`)
  return out.replace(ASSIGNED, (_, name, sign, double, single) => {
    const quote = double !== undefined ? '"' : single !== undefined ? "'" : ''
    return `${name}${sign}${quote}${REDACTED}${quote}`
  })
}

/** `value` with every string in it redacted, at any depth; base64 data, as of an image, is left whole. */
export function redactedDeep<T>(value: T, known: readonly string[]): T {
  if (typeof value === 'string') return redacted(value, known) as T
  if (Array.isArray(value)) return value.map(item => redactedDeep(item, known)) as T
  if (value && typeof value === 'object') {
    const isBase64 = (value as { type?: unknown }).type === 'base64'
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, isBase64 && key === 'data' ? item : redactedDeep(item, known)]),
    ) as T
  }
  return value
}
