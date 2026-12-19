import { expect, test } from 'bun:test'

import type { Model, ModelMap } from '../src/types'
import { MODELS, SCORES } from './fixtures'
import { candidatesOf, FAMILIES, findChanges, proposeMap } from '../src/map'

const model = (name: string, live = false): Model => ({
  model_name: name,
  supplier_string: `external_${name}`,
  max_model_len: 1000,
  live,
})
const plain = (count: number): Model[] =>
  Array.from({ length: count }, (_, index) => model(`m${index}`, index % 2 === 0))
const ranked = { external_m0: 0.1, external_m1: 0.2, external_m2: 0.3, external_m3: 0.4 }
const names = (map: ModelMap | null) => map && FAMILIES.map(family => map[family]?.model_name ?? null)

test('every PNYX model with a known length is a candidate, frozen or live', async () => {
  const listed = candidatesOf([...MODELS, model('pnyx_router', true)])

  expect(listed.map(one => one.model_name)).toEqual([
    'qwen/qwen3.8-flash',
    'anthropic/claude-haiku-4.5',
    'deepseek/deepseek-v4.1-flash',
    'qwen/qwen4-35b-a3b',
    'anthropic/claude-sonnet-4.6',
    'x-ai/grok-4.5',
  ])
})

test('the recorded models give the map written in the SPEC', async () => {
  expect(names(proposeMap(MODELS, SCORES))).toEqual([
    'anthropic/claude-haiku-4.5',
    'anthropic/claude-sonnet-4.6',
    'x-ai/grok-4.5',
    'deepseek/deepseek-v4.1-flash',
  ])
})

test('without a name match the rows fill from Fable down, one model each', async () => {
  expect(names(proposeMap(plain(4), ranked))).toEqual(['m0', 'm1', 'm2', 'm3'])
  expect(names(proposeMap(plain(3), ranked))).toEqual([null, 'm0', 'm1', 'm2'])
  expect(names(proposeMap(plain(2), ranked))).toEqual([null, null, 'm0', 'm1'])
  expect(names(proposeMap(plain(1), ranked))).toEqual([null, null, null, 'm0'])
  expect(proposeMap([], ranked)).toBe(null)
})

test('a model without a score is proposed only by its name', async () => {
  expect(names(proposeMap(MODELS, {}))).toEqual([
    'anthropic/claude-haiku-4.5',
    'anthropic/claude-sonnet-4.6',
    null,
    null,
  ])
  expect(names(proposeMap(plain(3), { external_m1: 0.2 }))).toEqual([null, null, null, 'm1'])
  expect(proposeMap(plain(3), {})).toBe(null)
})

test('of two models named after one row the best scored takes it', async () => {
  const models = [model('a/haiku-1'), model('b/haiku-2')]
  const scores = { 'external_a/haiku-1': 0.6, 'external_b/haiku-2': 0.7 }

  expect(names(proposeMap(models, scores))).toEqual(['b/haiku-2', null, null, null])
})

test('a row filled by score is never below the row under it', async () => {
  const models = [...plain(2), model('x/haiku-9')]
  const scores = { external_m0: 0.5, external_m1: 0.95, 'external_x/haiku-9': 0.9 }

  expect(names(proposeMap(models, scores))).toEqual(['x/haiku-9', null, null, 'm1'])
})

test('a mapped model that is gone or stands in two rows is reported once, a frozen one is not', async () => {
  const map = proposeMap(MODELS, SCORES)!
  const gone = MODELS.filter(one => one.model_name !== 'deepseek/deepseek-v4.1-flash')
  const kinds = (changes: ReturnType<typeof findChanges>) => changes.map(change => [change.model_name, change.kind])

  expect(findChanges(map, MODELS)).toEqual([])
  expect(kinds(findChanges(map, gone))).toEqual([['deepseek/deepseek-v4.1-flash', 'gone']])
  expect(kinds(findChanges({ ...map, sonnet: map.fable, opus: map.fable }, MODELS))).toEqual([
    ['deepseek/deepseek-v4.1-flash', 'repeated'],
  ])
})
