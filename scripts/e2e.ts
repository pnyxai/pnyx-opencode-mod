/**
 * End to end against a real OpenCode, with nothing real behind it: a fake Anthropic API
 * (`fake-anthropic.mjs`) and the PNYX gateway stub, both on 127.0.0.1, a made-up provider
 * key and a made-up PNYX token, and a throwaway HOME. Spends nothing, sends nothing out.
 *
 *   OPENCODE_BIN=/path/to/opencode bun run scripts/e2e.ts
 *
 * It starts OpenCode's background service in the throwaway HOME, saves the map PNYX
 * proposes and the Switch mode over the plugin's RPC (as the TUI would), runs one prompt
 * with `opencode run`, and checks that PNYX was asked, the request moved to Haiku, and the
 * trace got its usage.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { recommends, startGateway } from '../test/gateway-stub'

const ROOT = resolve(import.meta.dir, '..')
const WORK = join(ROOT, '.e2e')
const HOME = join(WORK, 'home')
const PROJECT = join(WORK, 'project')
const OPENCODE = process.env.OPENCODE_BIN ?? 'opencode'
const ANTHROPIC_PORT = 47_112

rmSync(WORK, { recursive: true, force: true })
mkdirSync(HOME, { recursive: true })
mkdirSync(PROJECT, { recursive: true })

const gateway = startGateway({ relay: recommends('claude-haiku-4.5', 'trace-e2e') })
const anthropicLog = join(WORK, 'anthropic.log')
const anthropic = Bun.spawn(['node', join(ROOT, 'scripts/fake-anthropic.mjs'), String(ANTHROPIC_PORT), anthropicLog], {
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
      },
      plugins: [{ package: ROOT, options: { token: '{env:PNYX_TOKEN}', url: gateway.url } }],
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
  PNYX_TOKEN: 'fake-pnyx-token-for-e2e',
}

async function opencode(...args: string[]): Promise<string> {
  const run = Bun.spawn([OPENCODE, ...args], { cwd: PROJECT, env, stdout: 'pipe', stderr: 'pipe' })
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
  await opencode('service', 'start')

  let state = await rpc('state', { sessionID: '' })
  for (let i = 0; !state.proposal && i < 20; i++) {
    await Bun.sleep(500)
    state = await rpc('state', { sessionID: '' })
  }
  check('PNYX proposes a map on the first start', state.proposal?.haiku?.model_name === 'anthropic/claude-haiku-4.5')
  check('the map is saved', (await rpc('saveMap', { map: state.proposal })).error === null)
  await rpc('setMode', { mode: 'switch' })

  const answer = await opencode('run', '--auto', 'What colour is a ripe banana?')
  await Bun.sleep(1000)
  check('the answer came from Haiku', answer.includes('fake answer from claude-haiku-5-5'))

  const requests = readFileSync(anthropicLog, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
  const agent = requests.filter(one => one.tools?.length > 0)
  check('the agent request went to Haiku', agent.length === 1 && agent[0].model === 'claude-haiku-5-5')

  const relays = gateway.received.filter(one => one.path === '/relay/text-generation/v1/messages')
  check('one relay for one request', relays.length === 1)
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
  check('/pnyx says it switched', status.includes('Last: Switched Opus → Haiku'))
  console.log(status)
} finally {
  await opencode('service', 'stop')
  anthropic.kill()
  await gateway.stop()
}

for (const [name, ok] of checks) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`)
process.exit(checks.every(([, ok]) => ok) ? 0 : 1)
