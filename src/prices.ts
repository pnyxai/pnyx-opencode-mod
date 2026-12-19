import type { Family } from './types'

/** A list price in USD per million tokens. */
export type Price = { input: number; output: number; cacheRead: number }

/** The price for a context of `fromTokens` up to `toTokens`, both included; no `toTokens`, no limit. */
export type PriceRange = { fromTokens: number; toTokens?: number; price: Price }

/** The Claude models the mod can price: the four the rows run, and older ones a session may still be on. */
export type ClaudeModel =
  | 'claude-haiku-5-5'
  | 'claude-sonnet-5-5'
  | 'claude-opus-5-5'
  | 'claude-fable-5-2'
  | 'claude-haiku-4-5'
  | 'claude-sonnet-5'
  | 'claude-sonnet-4-6'
  | 'claude-opus-5'
  | 'claude-opus-4-8'
  | 'claude-fable-5-1'
  | 'claude-fable-5'

/**
 * Each Claude model's list price, by the length of the context.
 *
 * Fixed here because Claude Code gives a mod no price table. Source: Anthropic's list
 * prices as of 2026-11-03. Haiku's cache reads are assumed at a tenth of input. Update
 * this, and the table in README.md, when Anthropic changes a price.
 */
export const PRICES: Record<ClaudeModel, readonly PriceRange[]> = {
  'claude-haiku-5-5': [
    { fromTokens: 0, toTokens: 100_000, price: { input: 0.1, output: 0.5, cacheRead: 0.01 } },
    { fromTokens: 100_001, price: { input: 0.5, output: 2.5, cacheRead: 0.05 } },
  ],
  'claude-sonnet-5-5': [{ fromTokens: 0, price: { input: 2, output: 10, cacheRead: 0.1 } }],
  'claude-opus-5-5': [{ fromTokens: 0, price: { input: 4, output: 20, cacheRead: 0.2 } }],
  'claude-fable-5-2': [{ fromTokens: 0, price: { input: 8, output: 40, cacheRead: 0.2 } }],
  // Older models: cache reads assumed at a tenth of input.
  'claude-haiku-4-5': [{ fromTokens: 0, price: { input: 1, output: 5, cacheRead: 0.1 } }],
  'claude-sonnet-5': [{ fromTokens: 0, price: { input: 2, output: 10, cacheRead: 0.2 } }],
  'claude-sonnet-4-6': [{ fromTokens: 0, price: { input: 3, output: 15, cacheRead: 0.3 } }],
  'claude-opus-5': [{ fromTokens: 0, price: { input: 5, output: 25, cacheRead: 0.5 } }],
  'claude-opus-4-8': [{ fromTokens: 0, price: { input: 5, output: 25, cacheRead: 0.5 } }],
  'claude-fable-5-1': [{ fromTokens: 0, price: { input: 10, output: 50, cacheRead: 1 } }],
  'claude-fable-5': [{ fromTokens: 0, price: { input: 10, output: 50, cacheRead: 1 } }],
}

/** `model`, an id as the API reports it (a dated one too, as `claude-haiku-4-5-20251001`), when the mod can price it. */
export const pricedModel = (model: string): ClaudeModel | null =>
  (Object.keys(PRICES) as ClaudeModel[]).find(known => new RegExp(`^${known}(-\\d{8})?(\\[.*\\])?$`).test(model)) ??
  null

/**
 * The Claude model each row stands for. PNYX prices a row at this model, since it is the
 * one that runs, not the PNYX model the row is mapped to.
 */
export const ROW_MODELS: Record<Family, ClaudeModel> = {
  haiku: 'claude-haiku-5-5',
  sonnet: 'claude-sonnet-5-5',
  opus: 'claude-opus-5-5',
  fable: 'claude-fable-5-2',
}

/** What `model` costs with a context of `contextTokens`. */
export function priceOf(model: ClaudeModel, contextTokens: number): Price {
  const ranges = PRICES[model]
  const range = ranges.find(
    ({ fromTokens, toTokens }) => contextTokens >= fromTokens && contextTokens <= (toTokens ?? Infinity),
  )

  return (range ?? ranges[0]!).price
}

/** A price as the price segments of `Pnyx-Local-Suppliers`: `input;output;cache read`. */
export function formatPrice({ input, output, cacheRead }: Price): string {
  return `${input};${output};${cacheRead}`
}

/** The tokens of one request, as the model's answer counts them. */
export type Tokens = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  /** The part of the cache writes kept for one hour; the rest is priced as five minutes. */
  ephemeral_1h_input_tokens?: number
}

/** A five-minute cache write costs input plus a quarter, a one-hour write twice the input. */
const CACHE_WRITE = 1.25
const CACHE_WRITE_HOUR = 2

/** What one request with these tokens costs on `model`, in USD at list price. */
export function costOf(model: ClaudeModel, tokens: Tokens): number {
  const { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens } = tokens
  const hour = tokens.ephemeral_1h_input_tokens ?? 0
  const { input, output, cacheRead } = priceOf(
    model,
    input_tokens + cache_read_input_tokens + cache_creation_input_tokens,
  )

  return (
    (input_tokens * input +
      (cache_creation_input_tokens - hour) * input * CACHE_WRITE +
      hour * input * CACHE_WRITE_HOUR +
      cache_read_input_tokens * cacheRead +
      output_tokens * output) /
    1e6
  )
}

/** A cost in USD to the cent, as `$0.44`; below half a cent, `<$0.01`. */
export function formatCost(usd: number): string {
  return usd < 0.005 ? '<$0.01' : `$${usd.toFixed(2)}`
}

/**
 * The Claude model a provider's id stands for, as `claude-haiku-5-5` for
 * `eu.anthropic.claude-haiku-5-5` or `anthropic/claude-haiku-5-5`; the longest one it holds,
 * so `claude-opus-5-5` wins over `claude-opus-5`.
 */
export const claudeModelIn = (id: string): ClaudeModel | null =>
  (Object.keys(PRICES) as ClaudeModel[])
    .filter(known => new RegExp(`(^|[./])${known}(?![\\d.])`).test(id))
    .sort((a, b) => b.length - a.length)[0] ?? null
