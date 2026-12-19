# Design: PNYX for OpenCode

What the plugin does and why; install and daily use are in [`README.md`](README.md). It is
a port of the PNYX mod for Claude Code (`pnyxai/pnyx-claude-mod`, `next` at `45caeb4`).
When this file and the code disagree, one of them is a
bug: fix it in the same change.

Labels: **read** = known from reading OpenCode v2.6.4's code or docs, not run; **tested**
= run against OpenCode 2.6.4 (the npm binary) or against PNYX
by the Claude Code mod; **inferred** = reasoned, not checked; **not verified** = nobody
looked. A statement without a label is a decision or what the code does.

## 1. Goal

Anyone with a PNYX account adds the plugin, sets a token, and says which PNYX model stands
for each of Claude's Haiku, Sonnet, Opus and Fable. From then on PNYX sees every request
of OpenCode's agent loop, says which of those four it recommends, and keeps a trace with
tokens and times. When the recommendation is not the model in use, the plugin shows it,
asks, or switches, as the user prefers. Setup must be the easiest part, and the plugin
never breaks a session because of PNYX. Out of scope: privacy filtering, trimming the
conversation itself, sending the model's answer text, a separate sidecar process or
proxy, running PNYX models, and OpenCode Desktop's GUI.

## 2. Decisions

- **One package, three parts** (`package.json` `exports`): the server part
  (`src/index.ts`, hooks and state), the TUI part (`src/tui.tsx`, band, commands,
  dialogs) and the RPC contract between them (`src/rpc.ts`). OpenCode still calls the
  model provider itself, with the user's own credentials, so PNYX never sees them.
- **PNYX is called through its relay in sidecar mode.** The plugin declares the mapped
  models as local suppliers; PNYX picks one, records a trace, and runs no model.
- **The token comes from the environment.** OpenCode has no masked plugin setting:
  `options` is plain text in `opencode.json` (**read**). The token is `options.token`,
  meant to be `{env:PNYX_TOKEN}` or `{file:…}`, which OpenCode substitutes (**read**;
  `{env:…}` **tested**), or else `PNYX_TOKEN`. The TUI never asks for it.
- **The URL, the mode and the model map live in the plugin's storage** (`ctx.storage`,
  **tested**), shared by every session of the server, and are set with `/pnyx setup` and
  `/pnyx mode`. `options.url` is the default URL until one is saved.
- **The decision is made in `experimental.model.resolve`.** It runs before every model
  request and may change the model within the provider (**read**, **tested**). It carries
  no messages, so the plugin reads the conversation with `ctx.session.context`, which at
  that point already holds the new prompt (**tested**). The hook is experimental in
  OpenCode (8, 9).
- **One PNYX request per agent-loop request**, subagents included. One function,
  `buildPayload` in `trace.ts`, decides what PNYX receives.
- **Every session sends, without asking.** `/pnyx off` stops the current session.
- **A decision holds for the whole prompt.** A change of model writes the whole
  conversation into the new model's cache (**tested** by the Claude Code mod). Deciding
  per tool step would pay that again and again, and ask once per step.
- **PNYX trouble never blocks the user.** No balance, a refused token, a dead URL or a
  slow answer: the request goes on unchanged, and the band says why.
- **Requests to PNYX use `fetch` with `redirect: "manual"`**, so the token never follows a
  redirect (PNYX redirects `/insights/models/` to plain HTTP, **tested** by the Claude
  Code mod), and time out after 10 s. All of them go through `send()` in `http.ts`.
- **Rows are priced at their Claude model** (3.4), from `src/prices.ts`, the Claude Code
  mod's table.

## 3. Behaviour

### 3.1 Start check

When the plugin loads (`setup`), and when a new top-level session is created (event
`session.created`, **tested**), the server checks PNYX in the background. No session
waits for it.

The check reads the stored URL, mode and map, then calls
`GET {url}/insights/models?service=text-generation` with the token. That one answer tests
the token and carries the balance in `Pnyx-Budget-Total-Usd`.

| Result | Band | Relays |
|---|---|---|
| no token | red "API key required", with "set PNYX_TOKEN and restart OpenCode"; no request | off |
| 200, no map | yellow "No model map, see /pnyx setup", and the first-map dialog (3.2) | off |
| 200, map saved | green "Connected", the mode, the TUI's model, the balance | on |
| 401 | red, PNYX's reason ("Invalid token", "Token expired"…), portal | off |
| 402 | red "No balance (reason)", portal | off |
| 403 | red "This routing profile cannot read insights" | off |
| 429 | yellow "Rate limited (retry in …)", with `/pnyx` | off until PNYX's `Retry-After`, at most 15 min |
| 3xx, other status, timeout, no network | yellow "Unreachable (reason)" | on, saved map |

Every 60 s, while there is a token, the server calls `GET {url}/healthz`, which carries no
token. A non-200 answer shows "Unreachable"; the next 200 clears it, and reads the models
again if the start check could not, at most every 15 minutes. The models are not read on
a timer: every call with the token counts against one rate limit (**read** by the Claude
Code mod). The balance is refreshed from each relay's `Pnyx-Budget-Total-Usd`.

A 429 from a relay, a usage update or the models read pauses every call with the token
until its `Retry-After` (a minute without one), never longer than 15 minutes. Meanwhile
requests go on unchanged, except that a prompt PNYX already answered keeps the model it
chose, and none is counted as failed. `/pnyx` asks PNYX again at once. A models read that
answers 200 ends the pause early; when it ends on its own, the server checks PNYX again
only if the start check was the one refused.

### 3.2 The model map

PNYX has no Haiku, Sonnet, Opus or Fable. It needs to know which of **its** models stands
for each, and it answers with one of those names. `map.ts` is the Claude Code mod's:

- Four rows, least capable first: Haiku, Sonnet, Opus, Fable.
- Candidates: every model whose `supplier_string` starts with `external_`, live or frozen,
  with a context length; PNYX's own router left out.
- No model in two rows: the server refuses to save one, and the TUI's picker hides in each
  row the models chosen in the others.
- Each row is saved as `{ model_name, supplier_string, max_model_len }`.

**First start.** With a token and no map, the server builds a proposal (`proposeMap`, the
leaderboard read only for this). The TUI offers it in a dialog when a session opens:
[Use it] [Edit] [Not now]. "Not now", Esc, or no TUI saves nothing; the next session
offers it again. A session that is off is not offered it. `/pnyx setup defaults` forgets
the stored URL and mode, checks PNYX, and saves the map PNYX proposes; it never touches
the token.

**Later starts.** A mapped model gone from PNYX, or one model in two rows, is offered once
per TUI in a dialog [Update] [Keep as is]. "Keep as is" silences that change; if it clears
and comes back, it is offered again. A frozen model is no change.

Only mapped rows are declared, and a model gone from PNYX is left out while PNYX lists
models. Requests are relayed while at least one row is declared, whatever model the
session uses.

### 3.3 Which sessions send

Every session with a token and a map sends; the plugin asks nothing.

- `/pnyx off` stops the current session: no conversation is relayed and the model is
  never changed. Commands (`/pnyx balance`, `/pnyx setup`) still call PNYX. `/pnyx on`
  sends again. A subagent's session follows its parent's state when it is first seen.
- `/pnyx off project` keeps the OpenCode project off in this and every later session,
  kept in storage: the project is `ctx.location.project.directory` (**read**). A session
  of that project starts off.

### 3.4 One PNYX request per model request

On each `experimental.model.resolve` with `kind: "primary"`, before OpenCode builds the
request (**tested**: `experimental.step` → `experimental.model.resolve` → `context` → the
provider): `POST {url}/relay/text-generation/v1/messages`. Titles, compactions and
`generate` (`kind` `title`, `compaction`, `generate`) are OpenCode's own requests and are
not relayed.

| Header / field | Value |
|---|---|
| `Authorization` | `Bearer <token>` |
| `Pnyx-Sidecar-Request` | `true` |
| `Pnyx-Local-Suppliers` | per declared row `<name>;<max_model_len>;<input>;<output>;<cache read>`, comma-separated |
| `Pnyx-Supplier-Allow` | the same names, comma-separated |
| `x-claude-code-session-id` | the id of the session's root (a subagent's parent, up to the top) |
| `User-Agent` | `pnyx-opencode-mod/<version> opencode/<version>`, on every request to PNYX |
| body | `{ "model": "PNYX/router", "messages": [...] }` |

`<name>` is `supplier_string` without `external_`. Prices are USD per million tokens of
the Claude model the row stands for (`ROW_MODELS`, `PRICES`), picked by context length:
the input of the session's last answer (input + cache read + cache write of the last
stored assistant message); a fresh session goes at the first range.

**What is sent.** The session's stored messages (`ctx.session.context`), turned into
Anthropic messages the way OpenCode turns them into a model request (**read**,
`to-llm-message.ts`): prompts (with a line `Attached file: <name>` per attachment, no
bytes), synthetic messages and skills as user text, shell commands the user ran (not
background ones), the model's text and tool calls as `tool_use`, their results as
`tool_result`, and a completed compaction's summary. OpenCode's own notices (`system`,
agent, model and folder switches, idle) and reasoning blocks are left out, as the Claude
Code mod left out `<system-reminder>`. OpenCode gives a plugin neither the system prompt
nor the tool list at this point, so PNYX gets neither.

Every string left then has its secrets replaced by `[redacted]` (`redact.ts`, the Claude
Code mod's): provider keys and tokens with a known shape, JWTs, private key blocks,
`Authorization` credentials, `Bearer` tokens, values given to names such as `PASSWORD`,
`TOKEN` or `API_KEY`, and the PNYX token itself (unit-tested). A secret with no such shape
is not caught.

A body over 4 MiB, PNYX's default limit, is not sent and is counted.

**The answer.** A good one is 200 with `Pnyx-Local-Request: true` and the trace id in
`Pnyx-Trace-Router`. The recommendation is in the body, as `relay_data.model_tag`
(**tested** by the Claude Code mod), matched to a row by name.

### 3.5 Which answers stop relays and which are counted

| Relay answer | What the plugin does |
|---|---|
| 200, `Pnyx-Local-Request: true`, trace id | use the recommendation; report usage later |
| 200 without `Pnyx-Local-Request: true` | PNYX ran and charged another model: stop until a new session |
| 401, 402 | stop this session, and mark the server's check refused so later sessions start refused; `/pnyx` clears it once PNYX answers OK |
| 403, or a message with "Service not configured" | stop until a new session |
| 200 without a trace id, any other status, timeout, no network | count as failed; the next request tries again |

A stop shows "Stopped for this session (reason)" in red, with a notice and the portal.
The plugin never retries a relay. OpenCode's hook carries no cancel signal (**read**), so
there is no "Cancelled with the prompt" outcome; what an interrupt during the wait does is
**not verified**.

### 3.6 What each mode does with a recommendation

The mode is `observe`, `ask` (the default) or `switch`, kept in storage.

| PNYX recommends | `observe` | `ask` | `switch` |
|---|---|---|---|
| the row in use | "Confirms Opus" | same | same |
| another row | shown only | the user is asked; the answer decides | the request goes out on it, with a notice |
| a row the provider does not offer | "… which `<provider>` does not offer · kept …" | same | same |
| a model not in the map, or nothing | shown; unchanged | same | same |

**Switching** sets `event.model` to the row's model in the request's own provider, since
the hook accepts no other provider (**read**, `runner/model.ts:143`): the id in use with
its Claude part swapped (`eu.anthropic.claude-opus-5-5` → `eu.anthropic.claude-haiku-5-5`),
else the row's own id, else the first id that holds it (`modelFor`, unit-tested). The
request and its records use the new model; the session keeps its selection (**read**,
**tested**). A session with no model of its own starts each step on its last step's model
(**tested**), so when a new prompt starts on the model the plugin moved it to, the plugin
puts it back on the one it had before deciding (unit-tested).

A prompt is opened by `experimental.step` with `first: true` (**tested**). A subagent is a
child session with `parentID` (**tested**): its requests are relayed and traced, never
wait and never decide.

**Waiting.** The first request of a prompt waits for PNYX up to 6 s. An answer in time
that maps to a row decides the prompt; its later requests keep that decision, do not
wait, and are relayed in the background. With no answer in 6 s the request goes on
unchanged and is counted as late; a late answer is shown and decides nothing.

**Asking.** One question per prompt. The server emits the RPC event `ask`; a TUI showing
that session (or one of its subagents) answers `seen` and opens a dialog "PNYX recommends
Haiku · switch from Opus?" with [Switch to Haiku] [Keep Opus], while the band counts down
(**tested** in `tmux`). Esc keeps the model. Left unanswered for 30 s, the TUI closes the
dialog and the server keeps the model ("ignored"). If no TUI says `seen` within 2 s
(`opencode run`, Desktop), the request goes on unasked ("nobody to ask"). There is no
"for the session" choice: with no `model` in the config, a new session starts on the
model of the last session used anywhere (**read**, `model.ts:360-381`), so changing the
session's model would change the default too.

### 3.7 Refusals: 401 and 402

A refusal interrupts nobody. The band shows PNYX's reason with the portal,
`https://app.pnyxai.com`. The request goes on unchanged and without waiting, and no relay
follows in that session. `/pnyx` asks PNYX again after a refusal, so a fixed token or a
topped-up balance takes effect without a new session.

### 3.8 The balance

The band shows `Pnyx-Budget-Total-Usd` with four decimals. `/pnyx balance` calls
`GET {url}/consumption/budget` and prints "PNYX balance: USD 12.4000 (plan 10.0000,
credit 2.4000)" with the portal. A 401 or 402 prints PNYX's reason; a 429 "try again in a
moment"; anything else "Could not read the PNYX balance (reason)". With no token, no
request is made.

### 3.9 Usage report

The server listens to `session.step.started`, `session.step.first-token`,
`session.step.ended` and `session.step.failed` (**tested**). The relay of a resolve is
bound to the next `step.started` of its session, and when the step ends:
`POST {url}/traces/{id}/update-usage` with `Pnyx-Sidecar-Request: true`. Metrics only,
`-1` when not measured, mapped as PNYX maps Anthropic usage:

`prompt_tokens` = input + cache read + cache write, `completion_tokens` = output,
`cached_tokens` = cache read, `cache_creation_tokens` = cache write,
`time_to_first_token_ms` and `total_generation_time_ms` from the step's dispatch time.
`status_code: 200` only after `step.ended`; a failed step sends its times only.

### 3.10 What the session spent

The band and `/pnyx` show "Spent: $0.12 · Haiku 7 · Opus 3": what the session's main
requests (not subagents) cost at list price, and how many ran on each model. Every main
step counts, also those PNYX is not asked about. Each is priced with the tokens OpenCode
reported, at the Claude model the step ran on (`claudeModelIn`, so a provider's id such
as `eu.anthropic.claude-haiku-5-5` is priced as `claude-haiku-5-5`), cache writes at 1.25
times input (OpenCode does not split one-hour writes). A model missing from the table is
priced as the newest of its row; one of no row is not counted. The band hides the figure
while the session is off or refused.

### 3.11 Remote mode

Off unless the plugin options have `"remote": true`. Words: a **local** model is one
OpenCode runs (any model OpenCode offers); a **remote** model is one PNYX runs, from the
token's routing profile, with a key kept in PNYX.

**Where.** `ctx.session.hook("http.request")`, which runs before every HTTP request of a
model call, for every provider, with the `Request` OpenCode built; a hook that sets
`event.response` makes OpenCode skip the request and read that response as the
provider's (**read**, `packages/core/src/session/model-request.ts` L586-597 at v2.6.4;
**tested** with `bun run e2e:remote`). `ctx.aisdk.hook("language")` was not used: it runs
only for models of AI SDK packages, and Anthropic and the other catalog providers are
native in 2.6.4 (**read**, `model-resolver.ts` L239-258).

**What goes to PNYX.** For a request of `kind: "primary"` whose URL ends in
`/v1/messages`, `/v1/chat/completions` or `/v1/responses`:
`POST {url}/relay/text-generation/<that ending>` with OpenCode's body as it is, but
`model` set to `PNYX/router` and every string redacted as in 3.4 (`stream`, `system`,
`tools` and the rest stay). Headers are only these; the provider's headers and key never
go (unit-tested, and checked in `e2e:remote`):

| Header | Value |
|---|---|
| `Authorization` | `Bearer <token>` |
| `Pnyx-Sidecar-Request` | `true` |
| `Pnyx-Local-Suppliers` | per local model with a PNYX model, `<name>;<max_model_len>[;<input>[;<output>[;<cache read>]]]`; left out with none |
| `x-claude-code-session-id` | the root session's id |
| `User-Agent` | as in 3.4 |

There is no `Pnyx-Supplier-Allow`: a request's allow list wins over the profile's lists,
so it would keep remote models out (**read** in the gateway's
code). The prices are optional segments, USD per million tokens, input, output,
cache read; a segment left out keeps the price PNYX knows for that model, `0` is free
(**read** in the gateway's code). The plugin sends the `models` option's prices,
else OpenCode's (`cost[0]` of the model), each on its own, and stops at the first one
missing.

**Which local models.** Every enabled model of `ctx.model.list()`, under the PNYX model
that stands for it: the `models` option's, else (a Claude model on `anthropic`) the saved
map's row for its family, else the PNYX model of the same name, compared without
provider, case, punctuation, date or `latest`. A model with none is not declared. One
PNYX name is declared once.

**The answer**, read as Iris Sidecar reads it (**read**, `pnyxai/iris-sidecar` `ab1785c`,
`src/relay.rs` L946-958):

| Answer | What the plugin does |
|---|---|
| 2xx, `Pnyx-Local-Request` other than `true` (in any case), or no such header | A remote model answered: OpenCode gets PNYX's status, body (as it streams) and its `Content-Type`, nothing else. Counted as remote; the spend adds `Pnyx-Cost-Usd`; no `update-usage` (the gateway records a remote relay's usage itself, **read** in the gateway's docs) |
| 2xx, `Pnyx-Local-Request: true` | A local pick, read as in 3.4 (`relay_data.model_tag`); the request goes on to its provider and its step reports usage as in 3.9 |
| Any other | As in 3.5; the request goes on to its provider |
| No answer starting within 20 s | Failed; the request goes on to its provider |

After a failure (a network error, no answer within 20 s, or any answer read as failed in 3.5)
the rest of that prompt's requests go straight to their provider without asking PNYX, so a
hung gateway costs one wait per prompt, not one per step. The next prompt asks again.

Iris returns a 4xx to its caller; the plugin lets the request go on locally instead, as
it does without remote mode, so PNYX never blocks the user's work.

**A local pick.** Only the prompt's first answer decides, and never a subagent's. The
request it came with is already built for the model in use, so a pick of another model
of the same provider holds from the prompt's next request: `observe` shows it, `switch`
moves the next requests, `ask` asks without holding the request and a yes moves the next
ones. A pick of another provider is only shown (`experimental.model.resolve` moves a
request only inside its provider, **read**). The next prompt starts again from the
session's model.

**Order.** `session.step.started` may come before or after the hook; the relay is joined
to the step either way (unit-tested both ways).

## 4. PNYX endpoints

All through `send()` in `http.ts`: `fetch`, `redirect: "manual"`, 10 s timeout,
`Authorization: Bearer <token>` when there is one, and the token replaced by `[token]` in
any answer or error before it is read.

| Call | Token | When |
|---|---|---|
| `GET /insights/models?service=text-generation` | yes | plugin load, each new top-level session, a URL saved, `/pnyx` after a refusal, `/pnyx setup defaults` |
| `GET /insights/leaderboard` | yes | a start without a map, `/pnyx setup defaults` |
| `GET /healthz` | no | every 60 s |
| `POST /relay/text-generation/v1/messages` | yes | each agent-loop request |
| `POST /traces/{id}/update-usage` | yes | after each relayed request ends |
| `GET /consumption/budget` | yes | `/pnyx balance` |

## 5. The URL, the token and text from PNYX

- The URL defaults to `options.url`, else `https://gateway.pnyxai.com`. The token goes
  wherever it points, so only an `https://` URL is taken, or `http://` for `localhost`,
  `127.0.0.1` and `[::1]`, and never a URL with a user name (`urlProblemOf`).
- The token is never shown: `/pnyx` and the setup say Set, Missing or Rejected.
- Text from PNYX is drawn as plain words: terminal escapes and control characters
  removed, whitespace collapsed, cut to 120 characters (`printable`).

## 6. Testing

- `bun test` runs `test/*.test.ts`. The server's core (`core.ts`) takes a `Host`; the
  tests give it a fake OpenCode with a clock that moves only when told
  (`test/harness.ts`), so the 6 s, 30 s, 60 s and 15 min waits run in no time and always
  the same way. HTTP-level tests talk to the gateway stub (`test/gateway-stub.ts`) on
  `127.0.0.1`. Tests use a fake token and check it never reaches the band, a notice, the
  status or a log.
- `bun run typecheck` checks the code against `@opencode/plugin@2.6.4`'s types.
- `bun run e2e` (`scripts/e2e.ts`) runs a real OpenCode service with the plugin, a fake
  Anthropic API and the gateway stub, in a throwaway `HOME`. It is not part of `bun test`
  because it needs the OpenCode binary.
- `bun run e2e:remote` (`scripts/e2e-remote.ts`) does the same with `remote: true`, in
  three prompts: a remote text answer (no local call), a remote tool call that OpenCode
  runs before the remote model's answer, and a local pick in `switch` that moves the
  prompt's next request to Haiku. It checks the provider key never reached the stub.
- The TUI was run by hand in `tmux` against the same setup.
- No CI or release workflow yet.

## 7. Known limits

- **Traces name the mapped PNYX model**, not the Claude model that ran.
- **`experimental.*` hooks.** `experimental.model.resolve` and `experimental.step` may
  change name or shape in a later OpenCode; the plugin is pinned to 2.6.4.
- **`opencode run --standalone` ends with its server**, so its last trace may get no
  metrics (**inferred**; with the background service the metrics arrived, **tested**).
- **Large conversations.** A request over 4 MiB is not relayed.
- **Remote mode moves a local pick one request late**, and never to another provider
  (3.11).
- **Remote mode and formats.** Only Anthropic Messages, OpenAI Chat Completions and OpenAI
  Responses go to PNYX; a WebSocket transport was not checked.
- **No Desktop UI.** OpenCode Desktop gets the server part only: relays, traces,
  `observe` and `switch`; `ask` finds nobody to ask.

## 8. Open questions

- **The session header.** The plugin sends `x-claude-code-session-id`, as the Claude Code
  mod did, with OpenCode's root session id. Does PNYX read another name for OpenCode?
- **Which model ran.** Traces name the mapped PNYX model. Could `update-usage` take the
  model that actually ran?
- **The last turn against the history.** Could PNYX weigh the current turn above the
  history, so that a new topic can lower the model while a follow-up keeps it?
- **Interrupting during the wait.** What OpenCode does with a resolve hook still waiting
  when the user interrupts was not checked.
- **Remote tool calls from other formats.** The remote tool call was tested with a
  remote answer in the Anthropic format. Whether PNYX turns a remote model's tool calls
  into the request's format for every pair of formats was not checked.
- **Which remote models a profile has.** The plugin cannot list them, so the band names a
  remote model only once it answered (`Pnyx-Trace-Supplier`).
- **Prices kept by hand.** As in the Claude Code mod; OpenCode's catalog has prices too,
  which could replace the table one day (D15).

## 9. Risks

- **Privacy.** With a token, every session sends its whole conversation, file contents
  included, and PNYX stores it with the trace. Secrets with a known shape are redacted
  first; others are not. The README says so before install and names `/pnyx off`.
- **The token in config.** `options` is plain text; a literal token in a project's
  `opencode.json` could be committed. The README and the setup say to use the
  environment.
- **Latency.** The first request of each prompt waits up to 6 s. In remote mode every
  request waits for PNYX to start answering, up to 20 s; after one failure the rest of the
  prompt does not wait.
- **Remote mode privacy.** The whole request, system prompt and tool definitions included,
  goes to PNYX, and to the remote model's provider when one answers. The README says so
  before install.
- **Cost of a switch.** A switch pays a cache write on the other model.
- **An experimental hook.** If OpenCode changes `experimental.model.resolve`, the plugin
  stops deciding; relays would stop with it.
