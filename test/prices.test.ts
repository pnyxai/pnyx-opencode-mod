import { expect, test } from 'bun:test'

import { FAMILIES } from '../src/map'
import { claudeModelIn, costOf, formatCost, formatPrice, PRICES, pricedModel, priceOf, ROW_MODELS } from '../src/prices'
import type { ClaudeModel } from '../src/prices'

for (const model of Object.keys(PRICES) as ClaudeModel[]) {
  test(`${model}'s ranges start at 0 and cover every length once`, () => {
    const ranges = PRICES[model]

    expect(ranges[0]!.fromTokens).toBe(0)
    ranges.slice(1).forEach((range, i) => expect(range.fromTokens).toBe(ranges[i]!.toTokens! + 1))
    expect(ranges.at(-1)!.toTokens).toBeUndefined()
  })

  test(`${model}'s prices are numbers PNYX accepts`, () => {
    for (const { price } of PRICES[model]) {
      for (const value of Object.values(price)) expect(Number.isFinite(value) && value >= 0).toBe(true)
    }
  })
}

test('every row runs a priced model', () => {
  for (const family of FAMILIES) expect(PRICES[ROW_MODELS[family]]).toBeDefined()
})

test('a range includes both of its ends', () => {
  expect(formatPrice(priceOf('claude-haiku-5-5', 0))).toBe('0.1;0.5;0.01')
  expect(formatPrice(priceOf('claude-haiku-5-5', 100_000))).toBe('0.1;0.5;0.01')
  expect(formatPrice(priceOf('claude-haiku-5-5', 100_001))).toBe('0.5;2.5;0.05')
  expect(formatPrice(priceOf('claude-opus-5-5', 900_000))).toBe('4;20;0.2')
})

/** A cost in millionths of a dollar, rounded so float error does not fail a test. */
const microDollars = (usd: number) => Math.round(usd * 1e6 * 1e6) / 1e6

test("a request costs its tokens at its model's list price, cache writes at 1.25 times input", () => {
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 200, cache_creation_input_tokens: 30 }
  expect(microDollars(costOf('claude-opus-5-5', usage))).toBe(10 * 4 + 30 * 5 + 200 * 0.2 + 5 * 20)
  expect(microDollars(costOf('claude-haiku-5-5', usage))).toBe(10 * 0.1 + 30 * 0.125 + 200 * 0.01 + 5 * 0.5)
})

test('the price range follows the whole context, cached tokens included', () => {
  const usage = { input_tokens: 1, output_tokens: 0, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 0 }
  expect(microDollars(costOf('claude-haiku-5-5', usage))).toBe(1 * 0.5 + 100_000 * 0.05)
})

test('one-hour cache writes cost twice the input, five-minute ones a quarter more', () => {
  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 100,
    ephemeral_5m_input_tokens: 60,
    ephemeral_1h_input_tokens: 40,
  }
  expect(microDollars(costOf('claude-opus-5-5', usage))).toBe(60 * 4 * 1.25 + 40 * 4 * 2)
})

test('an older model is priced at its own list price', () => {
  const usage = { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  expect(microDollars(costOf('claude-opus-4-8', usage))).toBe(50)
})

test('a model is known by its id, with a date or a context suffix, and never by a longer one', () => {
  expect(pricedModel('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5')
  expect(pricedModel('claude-opus-5-5[1m]')).toBe('claude-opus-5-5')
  expect(pricedModel('claude-sonnet-5-5')).toBe('claude-sonnet-5-5')
  expect(pricedModel('claude-sonnet-5')).toBe('claude-sonnet-5')
  expect(pricedModel('claude-sonnet-5-9')).toBeNull()
})

test('a cost reads to the cent', () => {
  expect(formatCost(0.4438)).toBe('$0.44')
  expect(formatCost(1.2)).toBe('$1.20')
  expect(formatCost(0.0003)).toBe('<$0.01')
})

test("a provider's id is priced as the Claude model it holds", () => {
  expect(claudeModelIn('claude-haiku-5-5')).toBe('claude-haiku-5-5')
  expect(claudeModelIn('eu.anthropic.claude-opus-5-5')).toBe('claude-opus-5-5')
  expect(claudeModelIn('global.anthropic.claude-fable-5-1')).toBe('claude-fable-5-1')
  expect(claudeModelIn('au.anthropic.claude-opus-5')).toBe('claude-opus-5')
  expect(claudeModelIn('anthropic/claude-sonnet-5-5')).toBe('claude-sonnet-5-5')
  expect(claudeModelIn('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5')
  expect(claudeModelIn('gpt-5')).toBeNull()
})
