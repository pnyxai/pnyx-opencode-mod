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

Anyone with a PNYX account adds the plugin, sets a token, and confirms which PNYX model
stands for each model they have in OpenCode, which the plugin finds by name where it can.
From then on PNYX sees every request of OpenCode's agent loop, says which of those models
it recommends, and keeps a trace with tokens and times. When the recommendation is not the model in use, the plugin shows it,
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
- **How long PNYX took is measured on a clock that only goes forward** (`performance.now()`,
  `Clock.elapsed`). The system clock can move back mid-request: a WSL2 session showed
  "· -2.0 s" in the band. Times that go to PNYX or to the TUI process stay on `Date.now()`.
- **The token comes from `opencode auth login pnyx`.** The plugin registers an integration
  `pnyx` (`ctx.integration.transform`) with two methods, a key and the env var
  `PNYX_TOKEN`, and reads `ctx.integration.connection.active('pnyx')` then `.resolve()` on
  every prompt, `/pnyx` command and dialog read, not only at start. All **tested** on
  OpenCode 2.6.4 with a probe plugin:
  - `opencode auth login pnyx` asks for the key in the terminal and stores it in
    `opencode.db` (mode 0600, the key as is). `auth list` shows "PNYX stored".
  - A plugin already running sees a login and a logout within its next read, with no
    reload or restart (polled every 2 s against a running service).
  - With only `PNYX_TOKEN` set where the server started, `active` is
    `{type: "env", name: "PNYX_TOKEN"}` and `resolve` gives its value as a key. With both,
    the stored key wins.
  - The bare `opencode auth login` picker opened on "Popular" without PNYX in view, so the
    docs name the target: `opencode auth login pnyx`.
  - `--answer key=…` failed ("Unknown form field: key") and would put the key in OpenCode's
    log as an argument: the docs give only the interactive form.

  `options.token` (`{file:…}` or `{env:…}`, which OpenCode substitutes, **read**; `{env:…}`
  **tested**) is used only when neither gives a token. `opencode.json` is plain text that a
  project may commit, so the token is never written there as is. A new, changed or removed
  token restarts the start check (3.1) at the next read. `/pnyx` waits for that check; the
  band and a prompt never do: it sets the check off and goes on as during the start
  check, so the first prompt after a login goes on unasked and the next one goes to PNYX
  (unit-tested). A check that throws is tried again at the next read, and a read that
  throws keeps the last token. A request's answer is cleaned of the token it went with,
  and its trace's usage update goes with that token, even if a login changed it meanwhile;
  after a logout, no request goes out before the check says "API key required"
  (unit-tested). The TUI never asks for the token itself: `ctx.ui` has no masked prompt (**read**).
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
- **Models are priced at OpenCode's prices** (3.4): what OpenCode pays for the model that
  runs, not a list kept in the plugin. The Claude Code mod kept a table because Claude Code
  gives a mod none; OpenCode gives one for every model.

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
| no token | red "API key required", with "opencode auth login pnyx"; no request | off |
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

PNYX knows its catalogue, not the user's OpenCode, and it answers with one of its own
names. The map says which PNYX model stands for each model OpenCode offers (a local
model): every enabled model of `ctx.model.list()`, with its name and its base price
(**read**, `@opencode/schema` `model.d.ts`). OpenCode may list a provider's models only
some time after the plugin loads (**tested**: at load, a fake Anthropic provider's models
were missing and only the keyless `opencode` ones were listed), so the list is read again
for every request and every time a TUI asks for the state; when a read fails, the last
list stays (unit-tested).

- Candidates: every PNYX model whose `supplier_string` starts with `external_`, live or
  frozen, with a context length; PNYX's own router left out.
- A local model takes, in order: the PNYX model the `models` option names for it; the one
  the user saved for it (`null`: none); the PNYX model of the same name, compared without
  provider, case, punctuation, a date or `latest`.
- A **suggestion** is for a local model with none of these: the PNYX model of the same
  line (first word) whose every word, release words such as `preview` aside, the local
  name has, of the same size (`8b`, `a3b`, `mini`, `pro`…) and, when both names have a
  version, the same major one; of those, the one sharing the most of the name, a live one
  first (`gemini-3-flash-preview` for `gemini-3.6-flash`; none for `claude-opus-5-5`, since
  no PNYX model is an Opus, for `claude-haiku-5-5`, since PNYX lists Haiku 4.5, or for
  `gpt-5.4-mini`). Another size or generation runs and costs otherwise, so PNYX would judge
  a model that does not run. It is declared only once the user accepts it.
- Several local models may stand for one PNYX model (`gemini-3.6-flash` and
  `gemini-flash-latest` for `gemini-3-flash-preview`). A recommended name means, in order
  (`rowOfTag`): the model in use, when it stands for it; else one of the request's
  provider, the one of the same name first, then the shortest id (an alias over a dated
  one); else one of another provider. Rows are declared in that order (`byChoice`), so a
  PNYX model several stand for goes at the prices of the one a switch would run.
- The map is saved by `provider/model`, each entry `{ model_name, supplier_string,
  max_model_len }` or `null`. A model with no entry follows its name, so a model OpenCode
  adds later is declared by name without a new save.

Measured on 2026-12-19 against the catalogue of `gateway.pnyxai.com` (43 candidates) and
the 126 models OpenCode 2.6.4 lists for Anthropic, Google, OpenAI and its own free ones:
8 matched by name, and 35 with the suggestions; of the 18 Google models, 9 (**tested**).

**First start.** With a token and no map, the server builds a proposal (`proposeMap`): every
local model the option leaves to the map, with its name match or its suggestion. The TUI
offers it in a dialog when a session opens: [Use it] [Edit] [Not now]. "Use it" saves it,
suggestions included. "Not now", Esc, or no TUI saves nothing; the next session offers it
again. A session that is off is not offered it. Nothing is relayed before a map is saved.
`/pnyx setup defaults` forgets the stored URL and mode, checks PNYX, and saves the map PNYX
proposes, with or without a map before; it never touches the token. The TUI offers the
first map when a session's band draws and again whenever the plugin's state changes, so a
check that ends later, as after a login, still brings it.

**Later starts.** A mapped model gone from PNYX is offered once per TUI in a dialog
[Update] [Keep as is]. "Keep as is"
silences that change; if it clears and comes back, it is offered again. A frozen model is
no change.

Only local models with a PNYX model are declared, and only those of the request's provider:
OpenCode moves a request only inside its provider (3.6), so PNYX would otherwise recommend
models nobody can switch to. One gone from PNYX is left out while PNYX lists models. Requests are relayed while at least one is declared. When no model of the
request's provider stands for a PNYX model, nothing is relayed and the band says so: "None
of your opencode models stands for a PNYX model · see /pnyx setup" (unit-tested).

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
| `Pnyx-Local-Suppliers` | per declared PNYX model `<name>;<max_model_len>[;<input>[;<output>[;<cache read>]]]`, comma-separated |
| `Pnyx-Supplier-Allow` | the same names, comma-separated, so PNYX never runs a remote model here |
| `x-claude-code-session-id` | the id of the session's root (a subagent's parent, up to the top) |
| `User-Agent` | `pnyx-opencode-mod/<version> opencode/<version>`, on every request to PNYX |
| body | `{ "model": "PNYX/router", "messages": [...] }` |

`<name>` is `supplier_string` without `external_`, once each. Prices are USD per million
tokens of the local model: the `models` option's, else OpenCode's base price (the `cost`
entry with no context `tier`, **read** in `@opencode/schema` `model.d.ts`; a model whose
price rises past a context length is sent at its lower price), each on its own, stopping
at the first one missing; a price left out is the one PNYX knows (**read** in the gateway's
code). A PNYX model that several local models stand for goes at the price of the model in
use, else of one of its provider.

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
(**tested** by the Claude Code mod), matched by name to a declared local model as 3.2
says.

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
| the model in use | "Confirms Gemini 3.1 Pro" | same | same |
| another model of the request's provider | shown only | the user is asked; the answer decides | the request goes out on it, with a notice |
| a model of another provider (remote mode only, 3.11) | "… (`<provider>`) · kept …, another provider" | same | same |
| a name no local model stands for, or nothing | shown; unchanged | same | same |

Models are named as OpenCode names them. **Switching** sets `event.model` to the local
model's id, in the request's own provider, since the hook accepts no other provider
(**read**, `runner/model.ts:143`; **tested** with a probe plugin: a move from an Anthropic
model to a Google one ended the prompt with "Model unavailable"). The
request and its records use the new model; the session keeps its selection (**read**,
**tested**). A session with no model of its own starts each step on its last step's model
(**tested**), so when a new prompt starts on the model the plugin moved it to, the plugin
puts it back on the one it had before deciding (unit-tested).

A prompt is opened by `experimental.step` with `first: true` (**tested**). A subagent is a
child session with `parentID` (**tested**): its requests are relayed and traced, never
wait and never decide.

**Waiting.** The first request of a prompt waits for PNYX up to 6 s. An answer in time
that names a local model decides the prompt; its later requests keep that decision, do not
wait, and are relayed in the background. With no answer in 6 s the request goes on
unchanged and is counted as late; a late answer is shown and decides nothing.

**Asking.** One question per prompt. The server emits the RPC event `ask`; a TUI showing
that session (or one of its subagents) answers `seen` and opens a dialog "PNYX recommends
Gemini 3 Flash · switch from Gemini 3.1 Pro?" with [Switch to Gemini 3 Flash] [Keep Gemini
3.1 Pro], while the band counts down
(**tested** in `tmux`). Esc keeps the model. Left unanswered for 30 s, the TUI closes the
dialog and the server keeps the model ("ignored"). If no TUI says `seen` within 2 s
(`opencode run`, Desktop), the request goes on unasked ("nobody to ask"). There is no
"for the session" choice: with no `model` in the config, a new session starts on the
model of the last session used anywhere (**read**, `model.ts:360-381`), so changing the
session's model would change the default too.

**When the switched model fails.** Before OpenCode retries a request its provider failed,
it runs the `retry` hook with the failed model, the error and its decision
(`{retry: true, delay}`), which the hook may change; then it calls `resolve` again with the
model the mod gave the request, not the user's (both **tested** with a probe plugin and a
429 from a fake provider). When the failed model was the mod's move for this prompt, the
mod answers `delay: 0` and the retry and the prompt's later requests go to the user's model
("Haiku failed (rate limit) · back to Opus"): the failed model's limit is not the user's
model's. Until the wait the provider asked for is over (`error.retryAfterMs`, else the
decision's delay), the failed model is not declared, so PNYX picks among the others
(unit-tested). OpenCode runs the hook only for a prompt's own requests: a 429 on a title
request, and a 400 "prompt is too long" OpenCode does not retry, never reached it
(**tested** with a probe plugin); such an error on the switched model ends the prompt. A
failure of the user's own model keeps OpenCode's decision; a delay of a minute
or more is shown ("OpenCode retries in 9 h", as a free-tier Gemini key's 429 on Gemini 3.1
Pro asked, **tested**). Unit-tested, and in `bun run e2e` (a 429 asking for 30 s is retried
on Opus in under a second).

### 3.7 Refusals: 401 and 402

A refusal interrupts nobody. The band shows PNYX's reason with the portal,
`https://app.pnyxai.com`. The request goes on unchanged and without waiting, and no relay
follows in that session. `/pnyx` asks PNYX again after a refusal, so a topped-up balance
takes effect without a new session. A new token from `opencode auth login pnyx` needs no
`/pnyx`: the next prompt reads it and sets off its check, and once PNYX takes it, the
sessions a refused token (401) stopped go on; a stop for another reason stays (unit-tested).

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

The band and `/pnyx` show "Spent: $0.12 · Gemini 3 Flash ×7 · Gemini 3.1 Pro ×3": what
the session's main requests (not subagents) cost, and how many ran on each model, by
OpenCode's name for it. Every main step counts, also those PNYX is not asked about. The
cost is `session.step.ended`'s own `cost` (**read**, `@opencode/schema`
`event-manifest.d.ts`), which OpenCode works out from its prices and the step's tokens,
reasoning at the output price (**read**, `@opencode/ai` `cost.js`). In remote mode a remote
answer adds `Pnyx-Cost-Usd`. The band hides the figure while the session is off or
refused.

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
(**read** in the gateway's code). The prices are those of 3.4.

**Which local models.** Those of 3.2, under the PNYX model the map gives them; without a
saved map, the ones with a PNYX model of the same name. One PNYX name is declared once.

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

### 3.12 PNYX's own models

PNYX routes the token's requests itself when they ask for a model of its own, such as
`PNYX/router`: PNYX picks the model from the routing profile, runs it and charges it. The
plugin offers these models in OpenCode as a provider, so a user sets nothing in
`opencode.json`: one `opencode auth login pnyx` gives both.

**The models.** `GET /relay/text-generation/v1/models` with the token, an OpenAI model list
with a `max_model_len` that is null when PNYX does not know it (**read**,
`ModelsV1Handler` in the gateway's code; **run** on 2026-12-21: `PNYX/router` with a null
length and `PNYX/pocket_network` at 131072, `Pnyx-Cost-Usd: 0`). PNYX does not trace this
call: it answers before the trace is written (**read**). It is read after each start check
that PNYX answered, so at load, after a login and after a URL is saved; an error keeps the
last list. Without a token, or with one PNYX refuses (401), the list is empty (unit-tested).

**The provider.** `ctx.provider.transform` adds provider `pnyx`, named PNYX, with
`integrationID: "pnyx"`, package `@opencode/ai/providers/openai-compatible` and `baseURL`
`<url>/relay/text-generation/v1`; each model is `Model.Info.default` with text input only
and, when PNYX gave one, its length as the context. OpenCode sends the token stored by
`opencode auth login pnyx` as `Authorization: Bearer` (**tested** in a real OpenCode 2.6.4
with a fake token and the stub, and in `bun run e2e`). `@ai-sdk/openai-compatible`, the
package of a hand-written provider, fails in 2.6.4 with "does not export
model(modelID, settings)" (**tested**). When the list changes, `ctx.provider.reload()` runs
the transform again with it (**tested**). With no model, nothing is added. A provider of the
same id in the user's config is left as it is, and the plugin logs it (**not tested** in a
real OpenCode).

**A request to one of them.** It is not relayed for a recommendation, in any mode, and
remote mode does not send it (unit-tested; `bun run e2e` checks no `/v1/messages` relay
went out). The answer's headers say what ran and what it cost: `Pnyx-Trace-Router`,
`Pnyx-Trace-Supplier` and `Request-Cost-Usd`, exposed as `Pnyx-Cost-Usd` (**read** in the
gateway's code, lines that set them before the body streams). The plugin reads them in
`ctx.session.hook("http.response", …, { providerID: "pnyx" })`, which runs for every
request of that provider, titles included (**tested**). It does not call `/traces`, which
charges for each read (**read**, `web_api/main.py`).

- The band shows `PNYX ran <model> · $<charge>` for the conversation's own requests, with
  `external_` taken off the supplier name.
- An answer that is not 2xx shows `PNYX refused it (HTTP <status>)` and adds no spend; a 401
  or a 402 also sets the check, as a relay's would. The hook runs for such an answer too
  (**tested** in `bun run e2e` with a 402).
- Every request adds PNYX's charge to the session's spend under the model's name, a title
  too: OpenCode titles a new session with its model, so the first prompt on `PNYX/router`
  makes two charged requests (**tested**, `kind: "title"`). A subagent's is not added, as for
  other models. No `update-usage` is sent: PNYX records its own relay.
- `/pnyx` says the spend counts PNYX's models at PNYX's charge.

PNYX's own models are not local models: they are left out of the map and the setup
(unit-tested).

## 4. PNYX endpoints

All through `send()` in `http.ts`: `fetch`, `redirect: "manual"`, 10 s timeout,
`Authorization: Bearer <token>` when there is one, and the token replaced by `[token]` in
any answer or error before it is read.

| Call | Token | When |
|---|---|---|
| `GET /insights/models?service=text-generation` | yes | plugin load, each new top-level session, a URL saved, `/pnyx` after a refusal, `/pnyx setup defaults` |
| `GET /relay/text-generation/v1/models` | yes | after each start check PNYX answered (3.12) |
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
- `bun run e2e` (`scripts/e2e.ts`) runs a real OpenCode service with the plugin, fake
  Anthropic and Gemini APIs and the gateway stub, in a throwaway `HOME`: one prompt on each
  provider, each moved inside its provider (Opus to Haiku 4.5, Gemini 3.1 Pro to Gemini 3
  Flash). OpenCode 2.6.4 calls Gemini models through Google's Interactions API
  (`POST /v1beta/interactions`, **tested**), so that is what `fake-gemini.mjs` answers. The
  token is stored with `opencode auth import`, as `opencode auth login pnyx` stores it, with a
  different `PNYX_TOKEN` in the environment: the relay must carry the stored one. It is not
  part of `bun test` because it needs the OpenCode binary.
- `bun run e2e:remote` (`scripts/e2e-remote.ts`) does the same with `remote: true`, in
  four prompts: a remote text answer (no local call), a remote tool call that OpenCode
  runs before the remote model's answer, a local pick in `switch` that moves the prompt's
  next request to Haiku 4.5, and a prompt on Gemini, whose format PNYX does not take, that
  goes to Google unchanged. It checks the provider key never reached the stub. Its token
  comes only from the `token` option, as `{file:…}`.
- `bun run e2e` also lists `pnyx/PNYX/router` with `opencode models` and sends one prompt
  to it: the stub answers in the OpenAI Chat Completions stream with what ran and its
  charge, and `/pnyx` must show them (3.12).
- The TUI was run by hand in `tmux` against the same setup.
- CI (`.github/workflows/check.yml`) runs the unit tests, the typecheck and the format
  check on every push to `main` and every pull request; the end-to-end runs need the
  OpenCode binary and stay local. A signed tag `vX.Y.Z[-rc.N]` that matches `package.json`
  runs `release.yml`: the checks, a GitHub release with the changelog's `## X.Y.Z` section,
  and the `next` branch (a final release also `stable`) moved to the tag.
- Until 0.1.0 is final the examples install `#next`; the final release points them at
  `#stable`. Users install a branch: `opencode plugin add` takes "npm registry or Git package
  specifier" (**read**, its `--help`). Installing from a local `git+file://…#main` worked
  and `opencode plugin check` named the commit (**tested**). Once the repository was public,
  `opencode plugin add github:pnyxai/pnyx-opencode-mod#next` installed v0.1.0-rc.1 with no
  credentials, and `opencode plugin list` named it by commit, a few seconds after the
  service started (**tested**).

## 7. Known limits

- **PNYX's own models: a length PNYX does not know** is OpenCode's default, 200000
  tokens (`Model.Info.default`, **run**), and only text goes in. `PNYX/router` has no
  length in the 2026-12-21 answer.
- **PNYX's own models get the token only from OpenCode.** OpenCode sends the key of the
  `pnyx` integration: `opencode auth login pnyx` (**tested**) or, by the integration's env
  method, `PNYX_TOKEN` (**not tested**). A token from the plugin's `token` option does not
  reach them.

- **An install from a branch follows it at each service start.** With
  `github:pnyxai/pnyx-opencode-mod#next`, OpenCode 2.6.4 fetched the branch again when its
  service started (rc.2 became rc.3 with no command), and `opencode plugin update` then
  found nothing. So a user on `#next` cannot stay on one candidate; whether `plugin update`
  ever moves a branch by itself was not checked.

- **Traces name the mapped PNYX model**, not the local model that ran.
- **A name match needs PNYX's catalogue.** While `/insights/models` fails, only the models
  saved in the map are declared, not those that follow their name or the `models` option
  (unit-tested); the proposal saves every match, so this touches models added later.
- **`experimental.*` hooks.** `experimental.model.resolve` and `experimental.step` may
  change name or shape in a later OpenCode; the plugin is pinned to 2.6.4.
- **`opencode run --standalone` ends with its server**, so its last trace may get no
  metrics (**inferred**; with the background service the metrics arrived, **tested**).
- **Large conversations.** A request over 4 MiB is not relayed.
- **Remote mode moves a local pick one request late**, and never to another provider
  (3.11).
- **An error OpenCode does not retry** on the model the plugin switched to (a conversation
  too long for it) ends the prompt: OpenCode runs no hook the plugin could answer (3.6).
- **Remote mode and formats.** Only Anthropic Messages, OpenAI Chat Completions and OpenAI
  Responses go to PNYX; a WebSocket transport was not checked.
- **No Desktop UI.** OpenCode Desktop gets the server part only: relays, traces,
  `observe` and `switch`; `ask` finds nobody to ask.
- **The stored token is not encrypted.** `opencode auth login pnyx` keeps it as is in
  OpenCode's `opencode.db`, readable only by the user (mode 0600, seen on Linux), as
  OpenCode keeps a provider's key.
- **The band follows a login at the next prompt or `/pnyx`.** Nothing reads the token
  between them, so a band that says "API key required" stays until then (seen in a real
  TUI), and that first prompt goes on without PNYX.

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
- **Signing in from Desktop.** Whether OpenCode Desktop lists the `pnyx` integration and
  asks for its key, as `opencode auth login` does, was not checked.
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
