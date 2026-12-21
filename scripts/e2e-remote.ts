/**
 * Remote mode end to end against a real OpenCode, with nothing real behind it: the fake
 * Anthropic and Gemini APIs and the PNYX gateway stub on 127.0.0.1, made-up keys, a throwaway
 * HOME. Spends nothing, sends nothing out.
 *
 *   OPENCODE_BIN=/path/to/opencode bun run scripts/e2e-remote.ts
 *
 * Three prompts, each in a fresh service:
 *   1. A remote model answers: the answer is PNYX's and no local call is made.
 *   2. A remote model calls a tool, then answers: OpenCode runs the tool between the two.
 *   3. PNYX picks a local model (Haiku 4.5) in Switch mode: the request goes to Anthropic, the
 *      trace gets its usage, and the prompt's next request moves to Haiku 4.5.
 *   4. A prompt on Gemini, whose format PNYX does not take: it goes to Google unchanged.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { recommends, remoteAnswer, startGateway } from '../test/gateway-stub'
import type { Reply } from '../test/gateway-stub'

const ROOT = resolve(import.meta.dir, '..')
const OPENCODE = process.env.OPENCODE_BIN ?? 'opencode'
const ANTHROPIC_PORT = 47_113
const GEMINI_PORT = 47_115
const PROVIDER_KEY = 'fake-provider-key-not-real'
const PNYX_TOKEN = 'fake-pnyx-token-for-e2e'

const checks: [string, boolean][] = []
const check = (name: string, ok: boolean) => checks.push([name, ok])

async function scenario(
  name: string,
  relay: Reply,
  prompt: string,
  mode: 'switch' | 'observe' = 'observe',
  model = 'anthropic/claude-opus-5-5',
) {
  const work = join(ROOT, '.e2e-remote', name)
  const home = join(work, 'home')
  const project = join(work, 'project')
  rmSync(work, { recursive: true, force: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, 'notes.md'), '# notes\n')
  writeFileSync(join(home, 'pnyx-token'), `${PNYX_TOKEN}\n`, { mode: 0o600 })

  const gateway = startGateway({ relay })
  const anthropicLog = join(work, 'anthropic.log')
  const anthropic = Bun.spawn(
    ['node', join(ROOT, 'scripts/fake-anthropic.mjs'), String(ANTHROPIC_PORT), anthropicLog],
    {
      stdout: 'ignore',
      stderr: 'inherit',
    },
  )
  const geminiLog = join(work, 'gemini.log')
  const gemini = Bun.spawn(['node', join(ROOT, 'scripts/fake-gemini.mjs'), String(GEMINI_PORT), geminiLog], {
    stdout: 'ignore',
    stderr: 'inherit',
  })
  await Bun.sleep(500)

  writeFileSync(
    join(project, 'opencode.jsonc'),
    JSON.stringify(
      {
        $schema: 'https://opencode.ai/config.json',
        model: 'anthropic/claude-opus-5-5',
        providers: {
          anthropic: { settings: { apiKey: PROVIDER_KEY, baseURL: `http://127.0.0.1:${ANTHROPIC_PORT}/v1` } },
          google: { settings: { apiKey: PROVIDER_KEY, baseURL: `http://127.0.0.1:${GEMINI_PORT}/v1beta` } },
        },
        plugins: [
          {
            package: ROOT,
            options: {
              token: `{file:${join(home, 'pnyx-token')}}`,
              url: gateway.url,
              remote: true,
              models: { 'anthropic/claude-opus-5-5': { model: 'x-ai/grok-4.5', input: 5, output: 25, cache: 0.5 } },
            },
          },
        ],
      },
      null,
      2,
    ),
  )

  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'),
    XDG_STATE_HOME: join(home, '.local/state'),
    XDG_CACHE_HOME: join(home, '.cache'),
  }
  // The token comes only from the option: none from opencode auth or the environment.
  delete env.PNYX_TOKEN
  const opencode = async (...args: string[]) => {
    const run = Bun.spawn([OPENCODE, ...args], { cwd: project, env, stdout: 'pipe', stderr: 'pipe' })
    const out = await new Response(run.stdout).text()
    await run.exited
    return out
  }
  const location = `?location%5Bdirectory%5D=${encodeURIComponent(project)}`
  const rpc = async (method: string, input: unknown): Promise<any> => {
    for (let attempt = 0; ; attempt++) {
      const out = await opencode('api', 'POST', `/api/rpc/pnyx/${method}${location}`, '-d', JSON.stringify({ input }))
      const answer = JSON.parse(out.split('\n')[0] ?? '{}')
      if (answer.type === 'rpc.unavailable' && attempt < 20) {
        await Bun.sleep(500)
        continue
      }
      if (!('output' in answer)) throw new Error(`${method}: ${out}`)
      return answer.output
    }
  }

  try {
    await Bun.spawn(['git', 'init', '-q'], { cwd: project }).exited
    await opencode('service', 'start')
    let state = await rpc('state', { sessionID: '' })
    // OpenCode lists the Anthropic models a moment after the plugin loads: the map on offer follows.
    for (let i = 0; !state.proposal?.['anthropic/claude-haiku-4-5'] && i < 20; i++) {
      await Bun.sleep(500)
      state = await rpc('state', { sessionID: '' })
    }
    await rpc('saveMap', { map: state.proposal })
    await rpc('setMode', { mode })

    const answer = await opencode('run', '--auto', '--model', model, prompt)
    await Bun.sleep(1000)
    const logOf = (path: string) =>
      existsSync(path)
        ? readFileSync(path, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map(line => JSON.parse(line))
        : []
    const requests = [...logOf(anthropicLog), ...logOf(geminiLog)]
    // POSTs only: the GET of PNYX's own models (`/v1/models`) is no relay.
    const relays = gateway.received.filter(
      one => one.method === 'POST' && one.path.startsWith('/relay/text-generation/'),
    )
    const sessionID = relays[0]?.headers['x-claude-code-session-id'] ?? ''
    const status = sessionID ? ((await rpc('command', { sessionID, args: '' })).text as string) : ''
    return { answer, agent: requests.filter(one => one.tools?.length > 0), relays, gateway, status }
  } finally {
    await opencode('service', 'stop')
    anthropic.kill()
    gemini.kill()
    await gateway.stop()
  }
}

const noSecretsSent = (gateway: { received: { headers: Record<string, string>; body: string }[] }) =>
  gateway.received.every(one => !JSON.stringify(one.headers).includes(PROVIDER_KEY) && !one.body.includes(PROVIDER_KEY))

try {
  {
    const run = await scenario('remote-text', remoteAnswer(), 'What colour is a ripe banana?')
    const sent = JSON.parse(run.relays[0]?.body ?? '{}')
    check('1. the answer came from the remote model', run.answer.includes('fake answer from remote gpt-x'))
    check('1. no local call was made', run.agent.length === 0)
    check('1. one PNYX request for one model request', run.relays.length === 1)
    check(
      '1. the token comes from the token option',
      run.relays[0]?.headers['authorization'] === `Bearer ${PNYX_TOKEN}`,
    )
    check(
      "1. PNYX got OpenCode's request, tools and system included",
      sent.model === 'PNYX/router' && sent.tools?.length > 0 && sent.system !== undefined,
    )
    check('1. the request was streamed', sent.stream === true)
    check(
      '1. no allow list, so the profile may pick a remote model',
      !('pnyx-supplier-allow' in (run.relays[0]?.headers ?? {})),
    )
    check(
      '1. local models declared with prices',
      /claude-haiku-4\.5;200000/.test(run.relays[0]?.headers['pnyx-local-suppliers'] ?? '') &&
        /grok-4\.5;500000;5;25;0\.5/.test(run.relays[0]?.headers['pnyx-local-suppliers'] ?? ''),
    )
    check('1. the provider key never went to PNYX', noSecretsSent(run.gateway))
    check(
      '1. no usage report for a remote answer',
      !run.gateway.received.some(one => one.path.endsWith('/update-usage')),
    )
    check('1. /pnyx shows the remote answer', run.status.includes('Last: Remote gpt-x answered · $0.0040'))
    console.log(run.status)
  }
  {
    const run = await scenario(
      'remote-tool',
      {
        ...remoteAnswer({ tool: { name: 'glob', input: { pattern: '*.md' } } }),
        then: remoteAnswer({ text: 'remote saw the files' }),
      },
      'List the markdown files.',
    )
    const second = JSON.parse(run.relays[1]?.body ?? '{}')
    const last = JSON.stringify(second.messages?.at(-1) ?? {})
    check('2. two PNYX requests: the tool call and the answer', run.relays.length === 2)
    check("2. OpenCode ran the remote model's tool call", last.includes('tool_result') && last.includes('notes.md'))
    check('2. the final answer came from the remote model', run.answer.includes('remote saw the files'))
    check('2. no local call was made', run.agent.length === 0)
  }
  {
    const run = await scenario(
      'local-pick',
      recommends('claude-haiku-4.5', 'trace-local'),
      'USE_TOOL:glob:{"pattern":"*.md"}',
      'switch',
    )
    check('3. the first request stayed on Opus', run.agent[0]?.model === 'claude-opus-5-5')
    check('3. the next request of the prompt moved to Haiku 4.5', run.agent[1]?.model === 'claude-haiku-4-5')
    check(
      '3. each local request got its usage report',
      run.gateway.received.filter(one => one.path === '/traces/trace-local/update-usage').length === run.agent.length,
    )
    check('3. the provider key never went to PNYX', noSecretsSent(run.gateway))
    check('3. /pnyx says it switched', /Switched .*Opus.* → .*Haiku.* from the next request/.test(run.status))
    console.log(run.status)
  }
  {
    const run = await scenario(
      'gemini-not-sent',
      remoteAnswer(),
      'What colour is a lime?',
      'observe',
      'google/gemini-3.1-pro-preview',
    )
    check(
      '4. the Gemini answer came from Google, unchanged',
      run.answer.includes('fake answer from gemini-3.1-pro-preview'),
    )
    check('4. the Gemini request reached Google', run.agent[0]?.model === 'gemini-3.1-pro-preview')
    check(
      '4. nothing of it went to PNYX',
      !run.gateway.received.some(
        one => (one.method === 'POST' && one.path.startsWith('/relay/')) || one.path.includes('/update-usage'),
      ),
    )
    check('4. the Google key never went to PNYX', noSecretsSent(run.gateway))
  }
} catch (error) {
  console.error(error)
  check('ran without errors', false)
}

for (const [name, ok] of checks) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`)
process.exit(checks.length > 0 && checks.every(([, ok]) => ok) ? 0 : 1)
