import { expect, test } from 'bun:test'

import { redacted, redactedDeep } from '../src/redact'

// Built from parts so that no real-looking secret sits in the repository for scanners to flag.
const part = (prefix: string, length: number, char = 'a') => prefix + char.repeat(length)
const SECRETS: Record<string, string> = {
  'an Anthropic key': part('sk-' + 'ant-api03-', 40),
  'an OpenAI key': part('sk-' + 'proj-', 40),
  'a GitHub token': part('gh' + 'p_', 36),
  'a fine-grained GitHub token': part('github' + '_pat_', 60),
  'an AWS access key id': part('AK' + 'IA', 16, 'A'),
  'a Slack token': part('xo' + 'xb-', 30, '1'),
  'a Google API key': part('AI' + 'za', 35),
  'a JWT': [part('ey' + 'J', 20), part('ey' + 'J', 20), part('', 20)].join('.'),
}

for (const [name, secret] of Object.entries(SECRETS)) {
  test(`${name} is redacted wherever it sits in the text`, () => {
    expect(redacted(`export KEY=${secret}\nnext line`, [])).toBe('export KEY=[redacted]\nnext line')
    expect(redacted(`"${secret}"`, [])).toBe('"[redacted]"')
  })
}

test('a private key block is redacted whole', () => {
  const block = ['-----BEGIN OPENSSH ' + 'PRIVATE KEY-----', 'b3BlbnNzaC1rZXk', '-----END OPENSSH PRIVATE KEY-----']
  expect(redacted(`key:\n${block.join('\n')}\ndone`, [])).toBe('key:\n[redacted]\ndone')
})

for (const line of [
  'password=hunter2hunter2',
  'DB_PASSWORD: "s3cr3t-value"',
  "api_key = 'abcdef123456'",
  'TOKEN=abcd1234efgh',
]) {
  test(`an assignment keeps its name and loses its value: ${line}`, () => {
    const out = redacted(line, [])
    expect(out).toContain('[redacted]')
    expect(out).not.toMatch(/hunter2|s3cr3t|abcdef123456|abcd1234efgh/)
    expect(out.split(/[=:]/)[0]).toBe(line.split(/[=:]/)[0])
  })
}

test('a quoted value keeps its quotes, spaces and all', () => {
  expect(redacted('password = "my secret phrase"', [])).toBe('password = "[redacted]"')
})

test('a bearer token is redacted, whatever its shape', () => {
  expect(redacted('-H "Authorization: Bearer 9f3c0a1b2c3d4e5f6a7b8c9d"', [])).toBe(
    '-H "Authorization: Bearer [redacted]"',
  )
})

for (const [given, expected] of [
  ['{"api_key": "abcdefgh12345678"}', '{"api_key": "[redacted]"}'],
  ["{'password': 'hunter2hunter2'}", "{'password': '[redacted]'}"],
  ['password = "it\'s a secret"', 'password = "[redacted]"'],
  ['-H "Authorization: pepitogrilloelloquillo"', '-H "Authorization: [redacted]"'],
  ['authorization: bearer abcdefghijklmnop1234', 'authorization: bearer [redacted]'],
  ['token bearer abcdefghijklmnop1234 ok', 'token bearer [redacted] ok'],
] as const) {
  test(`a secret is redacted in another form too: ${given}`, () => {
    expect(redacted(given, [])).toBe(expected)
  })
}

test('the secrets it is given are redacted, the PNYX token among them', () => {
  expect(redacted('my token is pnyx-fake-token-123 ok', ['pnyx-fake-token-123'])).toBe('my token is [redacted] ok')
})

test('ordinary text is left alone', () => {
  const text = 'The password field is required; set token_limit=100 and see skeleton-key.md and task-123.'
  expect(redacted(text, [])).toBe(text)
})

test('an image keeps its data, even where it happens to look like a key', () => {
  const data = 'iVBORw0KGgo/' + part('AI' + 'za', 35) + '+AAAA'
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }
  const text = { type: 'text', text: 'my key ' + part('AI' + 'za', 35) }

  expect(redactedDeep([image, text], [])).toEqual([image, { type: 'text', text: 'my key [redacted]' }])
})
