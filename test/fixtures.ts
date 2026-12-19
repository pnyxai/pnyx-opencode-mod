import type { Model } from '../src/types'

const model = (model_name: string, name: string, max_model_len: number | null, live: boolean): Model => ({
  model_name,
  supplier_string: name.startsWith('pokt') ? name : `external_${name}`,
  max_model_len,
  live,
})

/** Trimmed from PNYX's answers of 2026-12-17 and 2026-12-18; the Pocket address is made up. */
export const MODELS: Model[] = [
  model('qwen/qwen3.8-flash', 'qwen3.8-flash', 1000000, true),
  model('anthropic/claude-haiku-4.5', 'claude-haiku-4.5', 200000, false),
  model('deepseek/deepseek-v4.1-flash', 'deepseek-v4.1-flash', 1048576, true),
  model('pokt1node', 'pokt1node', null, true),
  model('qwen/qwen4-35b-a3b', 'qwen4-35b-a3b', 1048576, true),
  model('qwen/qwen3.8-max', 'qwen3.8-max', null, false),
  model('anthropic/claude-sonnet-4.6', 'claude-sonnet-4.6', 1000000, false),
  model('x-ai/grok-4.5', 'grok-4.5', 500000, false),
]

export const SCORES: Record<string, number> = {
  'external_deepseek-v4.1-flash': 0.826,
  'external_grok-4.5': 0.81,
  'external_qwen3.8-flash': 0.805,
  pokt1node: 0.791,
  'external_qwen3.8-max': 0.79,
  'external_qwen4-35b-a3b': 0.726,
  'external_claude-sonnet-4.6': 0.676,
  external_pnyx_router: 0.639,
  'external_claude-haiku-4.5': 0.616,
}

/** The leaderboard answers an object keyed by position, not a list. */
export const LEADERBOARD = Object.fromEntries(
  Object.entries(SCORES).map(([supplier_string, average], position) => [position, { supplier_string, average }]),
)
