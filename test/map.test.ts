import { describe, expect, test } from 'bun:test'

import type { MappedModel, Model } from '../src/types'
import { MODELS } from './fixtures'
import {
  candidatesOf,
  findChanges,
  localRows,
  normalized,
  priceSegments,
  proposeMap,
  rowOfTag,
  suggestionFor,
  suppliersOf,
  toMapped,
} from '../src/map'
import type { LocalModel } from '../src/map'

const local = (providerID: string, id: string, prices: LocalModel['prices'] = {}): LocalModel => ({
  providerID,
  id,
  name: id,
  prices,
})
const pnyxOf = (rows: ReturnType<typeof localRows>) =>
  rows.map(row => [`${row.providerID}/${row.id}`, row.pnyx.model_name, row.source])

/** A user's OpenCode with a Gemini key and an Anthropic key, as `opencode models` lists them. */
const MINE = [
  local('google', 'gemini-3.1-pro-preview'),
  local('google', 'gemini-3.6-flash'),
  local('google', 'gemini-2.5-flash-lite'),
  local('google', 'gemini-4-neon'),
  local('anthropic', 'claude-haiku-4-5'),
  local('anthropic', 'claude-haiku-4-5-20251001'),
  local('anthropic', 'claude-opus-5-5'),
]

test('every PNYX model with a known length is a candidate, frozen or live', () => {
  const router: Model = {
    model_name: 'pnyx_router',
    supplier_string: 'external_pnyx_router',
    max_model_len: 1,
    live: true,
  }
  expect(candidatesOf([...MODELS, router]).map(one => one.model_name)).toEqual([
    'qwen/qwen3.8-flash',
    'anthropic/claude-haiku-4.5',
    'deepseek/deepseek-v4.1-flash',
    'qwen/qwen4-35b-a3b',
    'anthropic/claude-sonnet-4.6',
    'x-ai/grok-4.5',
    'google/gemini-3-flash-preview',
    'google/gemini-3.1-flash-lite-preview',
    'google/gemini-3.1-pro-preview',
  ])
})

describe('the local models a request declares', () => {
  test('names compare without provider, case, punctuation, date or latest', () => {
    expect(normalized('anthropic/claude-haiku-4.5')).toBe('claude-haiku-4-5')
    expect(normalized('Claude_Haiku_4.5-20251001')).toBe('claude-haiku-4-5')
    expect(normalized('qwen3.8-flash:latest')).toBe('qwen3-8-flash')
  })

  test('a local model takes the PNYX model of the same name, with OpenCode prices', () => {
    const rows = localRows([local('ollama', 'qwen3.8-flash', { input: 0, output: 0, cache: 0 })], MODELS, {}, null)
    expect(rows).toEqual([
      {
        providerID: 'ollama',
        id: 'qwen3.8-flash',
        label: 'qwen3.8-flash',
        pnyx: { model_name: 'qwen/qwen3.8-flash', supplier_string: 'external_qwen3.8-flash', max_model_len: 1000000 },
        prices: { input: 0, output: 0, cache: 0 },
        source: 'name',
      },
    ])
  })

  test('without a saved choice only same names are declared; a guess waits for the user', () => {
    expect(pnyxOf(localRows(MINE, MODELS, {}, {}))).toEqual([
      ['google/gemini-3.1-pro-preview', 'google/gemini-3.1-pro-preview', 'name'],
      ['anthropic/claude-haiku-4-5', 'anthropic/claude-haiku-4.5', 'name'],
      ['anthropic/claude-haiku-4-5-20251001', 'anthropic/claude-haiku-4.5', 'name'],
    ])
  })

  test('with suggest, a model with no name match takes the closest PNYX model, even one another model stands for', () => {
    const flash = [local('google', 'gemini-3-flash-preview'), local('google', 'gemini-flash-latest')]
    expect(pnyxOf(localRows([...MINE, ...flash], MODELS, {}, {}, true))).toEqual([
      ['google/gemini-3.1-pro-preview', 'google/gemini-3.1-pro-preview', 'name'],
      ['google/gemini-3.6-flash', 'google/gemini-3-flash-preview', 'suggested'],
      ['anthropic/claude-haiku-4-5', 'anthropic/claude-haiku-4.5', 'name'],
      ['anthropic/claude-haiku-4-5-20251001', 'anthropic/claude-haiku-4.5', 'name'],
      ['google/gemini-3-flash-preview', 'google/gemini-3-flash-preview', 'name'],
      ['google/gemini-flash-latest', 'google/gemini-3-flash-preview', 'suggested'],
    ])
  })

  test("the user's choice wins over the name, and null declares the model under no PNYX model", () => {
    const saved = {
      'google/gemini-3.1-pro-preview': null,
      'google/gemini-4-neon': {
        model_name: 'x-ai/grok-4.5',
        supplier_string: 'external_grok-4.5',
        max_model_len: 500000,
      },
    }
    expect(pnyxOf(localRows(MINE, MODELS, {}, saved))).toEqual([
      ['google/gemini-4-neon', 'x-ai/grok-4.5', 'chosen'],
      ['anthropic/claude-haiku-4-5', 'anthropic/claude-haiku-4.5', 'name'],
      ['anthropic/claude-haiku-4-5-20251001', 'anthropic/claude-haiku-4.5', 'name'],
    ])
  })

  test('the models option names the PNYX model and sets prices, each one on its own, over any choice', () => {
    const [row] = localRows(
      [local('lab', 'my-finetune', { input: 1, output: 2, cache: 0.1 })],
      MODELS,
      { 'lab/my-finetune': { model: 'deepseek/deepseek-v4.1-flash', output: 0 } },
      { 'lab/my-finetune': null },
    )
    expect(row!.pnyx.supplier_string).toBe('external_deepseek-v4.1-flash')
    expect(row!.prices).toEqual({ input: 1, output: 0, cache: 0.1 })
    expect(row!.source).toBe('option')
  })

  test('a name PNYX does not list, or a model with no match, declares nothing', () => {
    expect(localRows([local('lab', 'qwen3.8-flash')], MODELS, { 'lab/qwen3.8-flash': 'not-a-model' }, null)).toEqual([])
    expect(localRows([local('lab', 'my-finetune')], MODELS, {}, null, true)).toEqual([])
  })

  test("PNYX's router and Pocket nodes never stand for a local model", () => {
    expect(localRows([local('lab', 'pokt1node'), local('lab', 'pnyx_router')], MODELS, {}, null, true)).toEqual([])
  })
})

describe('the closest PNYX model', () => {
  const candidates = candidatesOf(MODELS)
  const suggested = (id: string) => suggestionFor(id, candidates)?.model_name ?? null

  test('one of the same line whose every word the local name has', () => {
    expect(suggested('gemini-3.6-flash')).toBe('google/gemini-3-flash-preview')
    expect(suggested('gemini-pro-latest')).toBe('google/gemini-3.1-pro-preview')
  })

  test('none of another size or another generation, which runs and costs otherwise', () => {
    const other = (name: string, live = true) => ({
      model_name: name,
      supplier_string: `external_${name}`,
      max_model_len: 131072,
      live,
    })
    const catalogue = candidatesOf([
      other('llama-3.3-70b-instruct'),
      other('qwen3-coder-480b'),
      other('gpt-5'),
      other('gpt-5-nano'),
      other('claude-opus-5-5'),
      ...MODELS,
    ])
    const closest = (id: string) => suggestionFor(id, catalogue)?.model_name ?? null
    expect(closest('llama-3.1-8b-instruct')).toBeNull()
    expect(closest('llama-3.1-70b-instruct')).toBe('llama-3.3-70b-instruct')
    expect(closest('qwen3-coder-30b')).toBeNull()
    expect(closest('gpt-4o')).toBeNull()
    expect(closest('gpt-4.1-nano')).toBeNull()
    expect(closest('gpt-5.2-nano')).toBe('gpt-5-nano')
    expect(closest('gpt-5.4-mini')).toBeNull()
    expect(closest('gpt-5.2-pro')).toBeNull()
    expect(closest('claude-3-opus')).toBeNull()
    expect(closest('gemini-2.0-flash-lite')).toBeNull()
    expect(closest('gemini-2.5-flash-lite')).toBeNull()
  })

  test('of two as close, the one PNYX runs now', () => {
    const one = (name: string, live: boolean) => ({
      model_name: name,
      supplier_string: `external_${name}`,
      max_model_len: 131072,
      live,
    })
    const catalogue = candidatesOf([one('mistral-7-preview', false), one('mistral-7-exp', true)])
    expect(suggestionFor('mistral-7', catalogue)?.model_name).toBe('mistral-7-exp')
  })

  test('none for another model of the same line, as Opus is not Haiku', () => {
    expect(suggested('claude-opus-5-5')).toBeNull()
    expect(suggested('gemini-4-neon')).toBeNull()
    expect(suggested('my-finetune')).toBeNull()
  })
})

describe('the first-start proposal', () => {
  test('every model the option leaves to the map, by name or by the closest one', () => {
    expect(proposeMap(MINE, MODELS, { 'google/gemini-2.5-flash-lite': 'x-ai/grok-4.5' })).toEqual({
      'google/gemini-3.1-pro-preview': {
        model_name: 'google/gemini-3.1-pro-preview',
        supplier_string: 'external_gemini-3.1-pro-preview',
        max_model_len: 1048576,
      },
      'google/gemini-3.6-flash': {
        model_name: 'google/gemini-3-flash-preview',
        supplier_string: 'external_gemini-3-flash-preview',
        max_model_len: 1048576,
      },
      'anthropic/claude-haiku-4-5': {
        model_name: 'anthropic/claude-haiku-4.5',
        supplier_string: 'external_claude-haiku-4.5',
        max_model_len: 200000,
      },
      'anthropic/claude-haiku-4-5-20251001': {
        model_name: 'anthropic/claude-haiku-4.5',
        supplier_string: 'external_claude-haiku-4.5',
        max_model_len: 200000,
      },
    })
  })

  test('none when no model has a match', () => {
    expect(proposeMap([local('lab', 'my-finetune')], MODELS, {})).toBeNull()
    expect(proposeMap([], MODELS, {})).toBeNull()
  })
})

test('a mapped model gone from PNYX is reported once; a frozen one is not, nor one PNYX model for several', () => {
  const grok = { model_name: 'x-ai/grok-4.5', supplier_string: 'external_grok-4.5', max_model_len: 500000 }
  const kinds = (changes: ReturnType<typeof findChanges>) => changes.map(change => [change.model_name, change.kind])
  const map = { 'google/a': grok, 'google/b': grok, 'anthropic/c': grok, 'google/d': null }

  expect(findChanges(map, MODELS)).toEqual([])
  expect(
    kinds(
      findChanges(
        map,
        MODELS.filter(one => one.model_name !== 'x-ai/grok-4.5'),
      ),
    ),
  ).toEqual([['x-ai/grok-4.5', 'gone']])
})

describe('the local model a recommendation names', () => {
  const rows = localRows(
    [
      local('anthropic', 'claude-haiku-4-5-20251001'),
      local('lab', 'claude-haiku-4-5'),
      local('anthropic', 'claude-haiku-4-5'),
      local('anthropic', 'claude-haiku-latest-alias'),
    ],
    MODELS,
    {},
    {
      'anthropic/claude-haiku-latest-alias': toMapped(
        MODELS.find(one => one.model_name === 'anthropic/claude-haiku-4.5') as MappedModel,
      ),
    },
  )
  const pick = (providerID: string, id: string) => rowOfTag(rows, 'claude-haiku-4.5', { providerID, id })
  const keyOfRow = (row: ReturnType<typeof pick>) => row && `${row.providerID}/${row.id}`

  test('the model in use, when it stands for it', () => {
    expect(keyOfRow(pick('anthropic', 'claude-haiku-latest-alias'))).toBe('anthropic/claude-haiku-latest-alias')
    expect(keyOfRow(pick('anthropic', 'claude-haiku-4-5-20251001'))).toBe('anthropic/claude-haiku-4-5-20251001')
  })

  test("else one of the request's provider: the one of the same name, else the shortest id", () => {
    expect(keyOfRow(pick('anthropic', 'claude-opus-5-5'))).toBe('anthropic/claude-haiku-4-5')
    expect(keyOfRow(pick('lab', 'other'))).toBe('lab/claude-haiku-4-5')
  })

  test('else one of another provider, and none for a name no model stands for', () => {
    expect(pick('google', 'gemini-3.1-pro-preview')?.id).toBe('claude-haiku-4-5')
    expect(rowOfTag(rows, 'grok-4.5', { providerID: 'anthropic', id: 'x' })).toBeNull()
  })
})

describe('the Pnyx-Local-Suppliers header', () => {
  test('prices go in their order and stop at the first one left out; 0 is free', () => {
    expect(priceSegments({ input: 3, output: 15, cache: 0.3 })).toBe(';3;15;0.3')
    expect(priceSegments({ input: 0, output: 0 })).toBe(';0;0')
    expect(priceSegments({ output: 15 })).toBe('')
    expect(priceSegments({})).toBe('')
  })

  test('each PNYX name once, with its length and the prices of its first row', () => {
    const rows = localRows(
      [local('ollama', 'qwen3.8-flash', { input: 0, output: 0, cache: 0 }), local('lab', 'qwen3.8-flash')],
      MODELS,
      {},
      null,
    )
    expect(suppliersOf(rows)).toBe('qwen3.8-flash;1000000;0;0;0')
  })
})
