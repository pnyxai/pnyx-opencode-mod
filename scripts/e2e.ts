/**
 * End to end against a real OpenCode, with nothing real behind it: a fake Anthropic API
 * (`fake-anthropic.mjs`), a fake Gemini API (`fake-gemini.mjs`) and the PNYX gateway stub, all
 * on 127.0.0.1, made-up provider keys and PNYX token (stored as `opencode auth login pnyx`
 * stores it), and a throwaway HOME. Spends nothing, sends nothing out.
 *
 *   OPENCODE_BIN=/path/to/opencode bun run scripts/e2e.ts
 *
 * It starts OpenCode's background service in the throwaway HOME, saves the map PNYX
 * proposes for OpenCode's Anthropic and Google models and the Switch mode over the plugin's RPC
 * (as the TUI would), runs one prompt on each provider with `opencode run`, and checks that
 * PNYX was asked with those models and their prices, each request moved inside its provider
 * (Opus to Haiku 4.5, Gemini 3.1 Pro to Gemini 3 Flash), and each trace got its usage. A last
 * prompt has Haiku 4.5 fail with a 429 asking to wait 30 s: the retry goes back to Opus at once.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { recommends, routedAnswer, startGateway } from '../test/gateway-stub'

const ROOT = resolve(import.meta.dir, '..')
const WORK = join(ROOT, '.e2e')
const HOME = join(WORK, 'home')
const PROJECT = join(WORK, 'project')
const OPENCODE = process.env.OPENCODE_BIN ?? 'opencode'
const ANTHROPIC_PORT = 47_112
const GEMINI_PORT = 47_114

rmSync(WORK, { recursive: true, force: true })
mkdirSync(HOME, { recursive: true })
mkdirSync(PROJECT, { recursive: true })

const gateway = startGateway({ relay: recommends('claude-haiku-4.5', 'trace-e2e') })
const anthropicLog = join(WORK, 'anthropic.log')
const failing = join(WORK, 'failing-model')
const anthropic = Bun.spawn(
  ['node', join(ROOT, 'scripts/fake-anthropic.mjs'), String(ANTHROPIC_PORT), anthropicLog, failing],
  {
    stdout: 'ignore',
    stderr: 'inherit',
  },
)
const geminiLog = join(WORK, 'gemini.log')
const gemini = Bun.spawn(['node', join(ROOT, 'scripts/fake-gemini.mjs'), String(GEMINI_PORT), geminiLog], {
  stdout: 'ignore',
  stderr: 'inherit',
})
await Bun.sleep(500)

writeFileSync(
  join(PROJECT, 'opencode.jsonc'),
  JSON.stringify(
    {
      $schema: 'https://opencode.ai/config.json',
      model: 'anthropic/claude-opus-5-5',
      providers: {
        anthropic: { settings: { apiKey: 'fake-key-not-real', baseURL: `http://127.0.0.1:${ANTHROPIC_PORT}/v1` } },
        google: { settings: { apiKey: 'fake-key-not-real', baseURL: `http://127.0.0.1:${GEMINI_PORT}/v1beta` } },
      },
      plugins: [{ package: ROOT, options: { url: gateway.url } }],
    },
    null,
    2,
  ),
)

const env = {
  ...process.env,
  HOME,
  XDG_CONFIG_HOME: join(HOME, '.config'),
  XDG_DATA_HOME: join(HOME, '.local/share'),
  XDG_STATE_HOME: join(HOME, '.local/state'),
  XDG_CACHE_HOME: join(HOME, '.cache'),
  // Loses to the token from opencode auth.
  PNYX_TOKEN: 'fake-env-token-that-loses',
}

const PNYX_TOKEN = 'fake-pnyx-token-for-e2e'
/** What the next `opencode` call reads on stdin. */
let input = ''

async function opencode(...args: string[]): Promise<string> {
  const run = Bun.spawn([OPENCODE, ...args], { cwd: PROJECT, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
  run.stdin.write(input)
  run.stdin.end()
  input = ''
  const out = await new Response(run.stdout).text()
  await run.exited
  return out
}

const location = `?location%5Bdirectory%5D=${encodeURIComponent(PROJECT)}`
async function rpc(method: string, input: unknown): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const out = await opencode('api', 'POST', `/api/rpc/pnyx/${method}${location}`, '-d', JSON.stringify({ input }))
    const answer = JSON.parse(out.split('\n')[0] ?? '{}')
    // The first call loads the plugin at this location; its RPC is there a moment later.
    if (answer.type === 'rpc.unavailable' && attempt < 20) {
      await Bun.sleep(500)
      continue
    }
    if (!('output' in answer)) throw new Error(`${method}: ${out}`)
    return answer.output
  }
}

const checks: [string, boolean][] = []
const check = (name: string, ok: boolean) => checks.push([name, ok])

try {
  await Bun.spawn(['git', 'init', '-q'], { cwd: PROJECT }).exited
  // As `opencode auth login pnyx` stores it; a login itself needs a terminal.
  input = JSON.stringify([
    { id: 'cred_e2e', integrationID: 'pnyx', label: 'PNYX', active: true, value: { type: 'key', key: PNYX_TOKEN } },
  ])
  await opencode('auth', 'import')
  await opencode('service', 'start')

  let state = await rpc('state', { sessionID: '' })
  // OpenCode lists the providers' models a moment after the plugin loads: the map on offer follows.
  const isListed = () =>
    state.proposal?.['anthropic/claude-haiku-4-5'] && state.proposal?.['google/gemini-3-flash-preview']
  for (let i = 0; !isListed() && i < 20; i++) {
    await Bun.sleep(500)
    state = await rpc('state', { sessionID: '' })
  }
  check(
    "PNYX proposes a map of OpenCode's models on the first start",
    state.proposal?.['anthropic/claude-haiku-4-5']?.model_name === 'anthropic/claude-haiku-4.5' &&
      state.proposal?.['google/gemini-3-flash-preview']?.model_name === 'google/gemini-3-flash-preview',
  )
  check('the map is saved', (await rpc('saveMap', { map: state.proposal })).error === null)
  await rpc('setMode', { mode: 'switch' })

  const answer = await opencode('run', '--auto', 'What colour is a ripe banana?')
  await Bun.sleep(1000)
  check('the answer came from Haiku 4.5', answer.includes('fake answer from claude-haiku-4-5'))

  const requests = readFileSync(anthropicLog, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
  const agent = requests.filter(one => one.tools?.length > 0)
  check('the agent request went to Haiku 4.5', agent.length === 1 && agent[0].model === 'claude-haiku-4-5')

  const relays = gateway.received.filter(one => one.path === '/relay/text-generation/v1/messages')
  check('one relay for one request', relays.length === 1)
  check(
    'the relay carries the token from opencode auth',
    relays[0]?.headers['authorization'] === `Bearer ${PNYX_TOKEN}`,
  )
  check(
    "the relay declared OpenCode's models at OpenCode's prices",
    /(^|,)claude-haiku-4\.5;200000;[\d.]+;[\d.]+/.test(relays[0]?.headers['pnyx-local-suppliers'] ?? ''),
  )
  check(
    'the relay carried the prompt',
    JSON.parse(relays[0]?.body ?? '{}').messages?.[0]?.content === 'What colour is a ripe banana?',
  )
  const usage = gateway.received.find(one => one.path === '/traces/trace-e2e/update-usage')
  const body = JSON.parse(usage?.body ?? '{}')
  check('the trace got its usage', body.status_code === 200 && body.completion_tokens === 7)
  check(
    'nothing went anywhere but the stubs',
    gateway.received.every(one => one.headers['host']?.startsWith('127.0.0.1')),
  )

  const sessionID = relays[0]?.headers['x-claude-code-session-id'] ?? ''
  const status = (await rpc('command', { sessionID, args: '' })).text as string
  check('/pnyx says it switched', /Last: Switched .*Opus.* → .*Haiku.*/.test(status))
  console.log(status)

  gateway.routes.relay = recommends('gemini-3-flash-preview', 'trace-gemini')
  const fromGemini = await opencode(
    'run',
    '--auto',
    '--model',
    'google/gemini-3.1-pro-preview',
    'What colour is a lime?',
  )
  await Bun.sleep(1000)
  check('the Gemini answer came from Gemini 3 Flash', fromGemini.includes('fake answer from gemini-3-flash-preview'))
  const geminiAgent = readFileSync(geminiLog, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
    .filter(one => one.tools?.length > 0)
  check(
    'the Gemini agent request moved inside Google, to Gemini 3 Flash',
    geminiAgent.length === 1 && geminiAgent[0].model === 'gemini-3-flash-preview',
  )
  const geminiRelay = gateway.received.filter(one => one.path === '/relay/text-generation/v1/messages')[1]
  check(
    "the Gemini relay declared Gemini 3.1 Pro first, at OpenCode's prices",
    /^gemini-3\.1-pro-preview;1048576;[\d.]+;[\d.]+/.test(geminiRelay?.headers['pnyx-local-suppliers'] ?? ''),
  )
  const geminiUsage = gateway.received.find(one => one.path === '/traces/trace-gemini/update-usage')
  const geminiBody = JSON.parse(geminiUsage?.body ?? '{}')
  check('the Gemini trace got its usage', geminiBody.status_code === 200 && geminiBody.completion_tokens === 7)

  gateway.routes.relay = recommends('claude-haiku-4.5', 'trace-failing')
  writeFileSync(failing, 'claude-haiku-4-5')
  const before = readFileSync(anthropicLog, 'utf8').trim().split('\n').length
  const retryStarted = Date.now()
  const fromRetry = await opencode('run', '--auto', 'What colour is a ripe cherry?')
  const retrySeconds = (Date.now() - retryStarted) / 1000
  await Bun.sleep(1000)
  const tried = readFileSync(anthropicLog, 'utf8')
    .trim()
    .split('\n')
    .slice(before)
    .map(line => JSON.parse(line))
    .filter(one => one.tools?.length > 0)
    .map(one => one.model)
  check('a 429 on Haiku 4.5 is retried on Opus', tried.join(',') === 'claude-haiku-4-5,claude-opus-5-5')
  check(`the retry did not wait the provider's 30 s (${retrySeconds.toFixed(1)} s)`, retrySeconds < 20)
  check('the retried answer came from Opus', fromRetry.includes('fake answer from claude-opus-5-5'))
  const retrySession = gateway.received.filter(one => one.path === '/relay/text-generation/v1/messages').at(-1)
  const retryStatus = (
    await rpc('command', { sessionID: retrySession?.headers['x-claude-code-session-id'] ?? '', args: '' })
  ).text as string
  check('/pnyx says it went back', /Last: .*Haiku.* failed \(rate limit\) · back to .*Opus/.test(retryStatus))

  const listed = await opencode('models')
  check(
    "PNYX's own models are OpenCode models, read with the token",
    listed.includes('pnyx/PNYX/router') && listed.includes('pnyx/PNYX/pocket_network'),
  )
  const messagesBefore = gateway.received.filter(one => one.path === '/relay/text-generation/v1/messages').length
  gateway.routes.relay = routedAnswer()
  const routedRun = await opencode(
    'run',
    '--auto',
    '--format',
    'json',
    '--model',
    'pnyx/PNYX/router',
    'What colour is the sky?',
  )
  await Bun.sleep(1000)
  check('the PNYX/router answer came from PNYX', routedRun.includes('fake answer from PNYX/router'))
  const routed = gateway.received.filter(one => one.path === '/relay/text-generation/v1/chat/completions')
  check(
    'every PNYX/router request went to PNYX with the token from opencode auth',
    routed.length > 0 &&
      routed.every(
        one => one.headers['authorization'] === `Bearer ${PNYX_TOKEN}` && JSON.parse(one.body).model === 'PNYX/router',
      ),
  )
  check(
    'a PNYX/router request is not relayed for a recommendation',
    gateway.received.filter(one => one.path === '/relay/text-generation/v1/messages').length === messagesBefore,
  )
  const routedSession = /"sessionID":"(ses_[^"]+)"/.exec(routedRun)?.[1] ?? ''
  const routedStatus = (await rpc('command', { sessionID: routedSession, args: '' })).text as string
  check('/pnyx says what PNYX ran and charged', /Last: PNYX ran gpt-x · \$0\.0021/.test(routedStatus))
  console.log(routedStatus)

  gateway.routes.relay = { status: 402, body: { message: 'no budget' } }
  const refusedRun = await opencode('run', '--auto', '--format', 'json', '--model', 'pnyx/PNYX/router', 'And at night?')
  await Bun.sleep(1000)
  const refusedSession = /"sessionID":"(ses_[^"]+)"/.exec(refusedRun)?.[1] ?? ''
  const refusedStatus = (await rpc('command', { sessionID: refusedSession, args: '' })).text as string
  check('/pnyx says PNYX refused a PNYX/router request', /Last: PNYX refused it \(HTTP 402\)/.test(refusedStatus))
} finally {
  await opencode('service', 'stop')
  anthropic.kill()
  gemini.kill()
  await gateway.stop()
}

for (const [name, ok] of checks) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`)
process.exit(checks.every(([, ok]) => ok) ? 0 : 1)
