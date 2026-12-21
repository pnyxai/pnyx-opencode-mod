import type { Model } from '../src/types'

const model = (model_name: string, name: string, max_model_len: number | null, live: boolean): Model => ({
  model_name,
  supplier_string: name.startsWith('pokt') ? name : `external_${name}`,
  max_model_len,
  live,
})

/** Trimmed from PNYX's answers of 2026-12-17, 2026-12-18 and 2026-12-19; the Pocket address is made up. */
export const MODELS: Model[] = [
  model('qwen/qwen3.8-flash', 'qwen3.8-flash', 1000000, true),
  model('anthropic/claude-haiku-4.5', 'claude-haiku-4.5', 200000, false),
  model('deepseek/deepseek-v4.1-flash', 'deepseek-v4.1-flash', 1048576, true),
  model('pokt1node', 'pokt1node', null, true),
  model('qwen/qwen4-35b-a3b', 'qwen4-35b-a3b', 1048576, true),
  model('qwen/qwen3.8-max', 'qwen3.8-max', null, false),
  model('anthropic/claude-sonnet-4.6', 'claude-sonnet-4.6', 1000000, false),
  model('x-ai/grok-4.5', 'grok-4.5', 500000, false),
  model('google/gemini-3-flash-preview', 'gemini-3-flash-preview', 1048576, false),
  model('google/gemini-3.1-flash-lite-preview', 'gemini-3.1-flash-lite-preview', 1048576, false),
  model('google/gemini-3.1-pro-preview', 'gemini-3.1-pro-preview', 1048576, false),
]

/** PNYX's `/relay/text-generation/v1/models` for a routing profile, as it answered on 2026-12-21. */
export const ROUTER_MODELS = {
  object: 'list',
  data: [
    { id: 'PNYX/router', object: 'model', created: 1797638400, owned_by: 'PNYX', max_model_len: null },
    {
      id: 'PNYX/pocket_network',
      object: 'model',
      created: 1797638400,
      owned_by: 'Pocket Network by PNYX',
      max_model_len: 131072,
    },
  ],
}
