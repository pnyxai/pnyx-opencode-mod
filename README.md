<p align="center">
  <img src="assets/icon.svg" width="96" height="96" alt="PNYX">
</p>

<h1 align="center">PNYX for OpenCode</h1>

<p align="center">
  <a href="https://github.com/pnyxai/pnyx-opencode-mod/actions/workflows/check.yml"><img src="https://github.com/pnyxai/pnyx-opencode-mod/actions/workflows/check.yml/badge.svg?branch=main" alt="check"></a>
  <a href="https://github.com/pnyxai/pnyx-opencode-mod/releases"><img src="https://img.shields.io/github/v/release/pnyxai/pnyx-opencode-mod?include_prereleases&sort=semver" alt="release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/pnyxai/pnyx-opencode-mod" alt="license"></a>
</p>

<p align="center">
  An OpenCode plugin that asks PNYX which model fits each request, and keeps a trace of
  every one in your PNYX account. A port of the PNYX mod for Claude Code.
</p>

---

## Before you install

- **Every session sends its conversation to PNYX.** Once a token is set, for each
  request of the agent loop, in every session of every project where the plugin loads,
  subagents included, the plugin sends PNYX the whole conversation so far: your prompts,
  the model's answers, tool calls and their results (so the contents of files the model
  read and the output of commands it ran), shell commands you ran, skills and
  compaction summaries. OpenCode's own notices (system updates, agent, model and folder
  switches) and the model's reasoning are left out; attachments go as their name only.
  PNYX stores it with the trace, together with the session's id.
- **Secrets with a known shape are replaced by `[redacted]` before it leaves.** Provider
  keys and tokens (Anthropic, OpenAI, GitHub, AWS, Slack, Google), JWTs, private key
  blocks, `Authorization` headers and `Bearer` tokens, values given to names such as
  `PASSWORD`, `TOKEN` or `API_KEY` (quoted or in JSON too), and your PNYX token. A secret
  with no such shape still goes out: the filter is a safety net, not a guarantee.
- **It goes to the URL you set.** The default is `https://gateway.pnyxai.com`. The plugin
  takes only an `https://` address (or `http://` on localhost), since your token goes
  with every request.
- **Your token stays out of config files.** `opencode auth login pnyx` keeps it in
  OpenCode's own database (on Linux `~/.local/share/opencode/opencode.db`, readable only by
  you), as OpenCode keeps a provider's key: as is, not encrypted. `opencode.json` is plain text that a
  project may commit: never paste the token there.
- **`/pnyx off` stops it for the current session only.** A new session sends again.
  `/pnyx off project` stops it for the OpenCode project you are in, in this and every
  later session. To stop it everywhere, remove the plugin from `plugins` or add
  `"-pnyx"` there.
- **Remote mode sends the whole request, and PNYX may answer it.** With `"remote": true`
  (off by default), each request of the agent loop goes to PNYX exactly as OpenCode built
  it for your provider: system prompt, tool definitions and the whole conversation, with
  the same secrets redacted. Your provider's key never goes with it. If your routing
  profile has a remote model that PNYX picks, PNYX runs it and its answer is what you
  see; that remote model's provider gets your request too. See
  [Remote models](#remote-models).
- **A PNYX model sends the whole request to PNYX, which runs it.** Picking
  `pnyx/PNYX/router` (or another model under the PNYX provider) sends each request as
  OpenCode built it, system prompt and tools included, to PNYX, and to the provider of the
  model PNYX picks. See [PNYX models](#pnyx-models).
- **Traces show the PNYX model your model is mapped to.** The request runs on your model,
  but the trace names the PNYX model that stands for it, which is another model when the
  map pairs two different names, until PNYX can store the real one.

## What it does

The plugin maps each model you have in OpenCode to the PNYX model that stands for it, by
name where PNYX lists the same model, and you confirm or change the map in `/pnyx setup`.
Then, for every request of the agent loop:

1. The plugin declares your mapped models to PNYX, at the prices OpenCode has for them,
   and sends the conversation.
2. PNYX answers which one it recommends, and records a trace.
3. The plugin shows the recommendation and lets the request go on. Only the first request
   of a prompt waits for PNYX, at most 6 seconds; the tool steps that follow go on at once
   and are traced in the background.
4. When the model answers, the plugin completes the trace with tokens and times.

What happens when PNYX recommends another of your models depends on your mode, set with
`/pnyx mode` or in `/pnyx setup`:

| Mode | What happens |
|---|---|
| `observe` | The recommendation is shown; the model never changes |
| `ask` (default) | A dialog asks once per prompt: switch this prompt, or keep yours. Left unanswered for 30 seconds, it closes and keeps yours |
| `switch` | The prompt goes on with the recommended model, without asking |

A decision holds for the whole prompt, so a prompt that runs many tools changes model at
most once. Each change of model costs a fresh prompt cache on the new model. The switch
stays inside your provider, since OpenCode moves a request only there, so PNYX is told only
about the models of the request's provider: with Gemini 3.1 Pro in use, PNYX chooses among
your Google models. Your session's own model never changes.

### The model map

PNYX knows its own catalogue, not your OpenCode. For each model OpenCode offers you:

- **Same name:** a model PNYX lists under the same name (case, punctuation, a date or
  `latest` aside), such as `google/gemini-3-flash-preview`, stands for itself.
- **Suggested:** a model with no PNYX model of its name gets the closest one of its line,
  size and generation, such as `gemini-3-flash-preview` for `gemini-3.6-flash`; none for
  `gpt-4o` (PNYX lists GPT-5) or `gpt-5.4-mini` (PNYX lists `gpt-5.4`). A suggestion counts
  only once you accept it: in the first-start proposal, or in `/pnyx setup`.
- **No trace:** a model with neither, or one you set to "no trace", is not declared, so
  PNYX never recommends it.

Several of your models may stand for one PNYX model, as `gemini-3.6-flash` and
`gemini-flash-latest` both for `gemini-3-flash-preview`. When PNYX recommends it, a model
in use that stands for it is kept; otherwise the request moves to the one of the same name,
else the one with the shortest id. Your choices win over names, and the `models` option
wins over both.

## Install

You need OpenCode 2.6.4, a PNYX account with a balance, and a token for your routing
profile. Your account is at [app.pnyxai.com](https://app.pnyxai.com).

```bash
opencode plugin add github:pnyxai/pnyx-opencode-mod#stable
```

Until 0.1.0 is final there is only a release candidate, on `next`: add
`github:pnyxai/pnyx-opencode-mod#next` instead. Later, `#next` is also where candidates come
before they are final. OpenCode fetches the branch again each time its background service
starts, so `opencode service stop` brings the newest release of that branch at the next
start, and `opencode plugin list` shows the commit in use (seen with OpenCode 2.6.4).

Then give OpenCode your token, once. Paste it when asked:

```bash
opencode auth login pnyx
```

No restart: the next prompt checks it with PNYX, and the ones after go through PNYX. The
same login adds [PNYX's own models](#pnyx-models) to `/models`. `opencode auth logout pnyx` removes it. Instead,
`PNYX_TOKEN` in the environment where OpenCode starts also works; a token from
`opencode auth login` wins over it.

On first start, the TUI proposes a map of your OpenCode models: the ones with a PNYX model
of the same name, and a suggestion for the ones without. Nothing is sent to PNYX until you
accept it. Edit it any time with `/pnyx setup`. More configurations are in
[`examples/`](examples).

PNYX recommends among the models your OpenCode providers already offer, with their own
keys. Two things about those keys, seen with OpenCode 2.6.4: a key in the environment, such
as `GEMINI_API_KEY`, wins over the `apiKey` in `opencode.json`; and OpenCode's background
service reads both when it starts, so closing the TUI is not enough. After changing a
provider's key, run `opencode service stop` from a shell that has the new value.

### Options

| Option | Default | What it does |
|---|---|---|
| `token` | none | Your PNYX token, used only when neither `opencode auth login pnyx` nor `PNYX_TOKEN` gives one. Use `"{file:…}"` or `"{env:…}"`, never the token itself |
| `url` | `https://gateway.pnyxai.com` | The PNYX URL until `/pnyx setup` saves another. Same rules: `https://`, or `http://` on localhost, no user name |
| `remote` | `false` | Remote mode: PNYX may answer a request with a remote model of your routing profile. See [Remote models](#remote-models) |
| `models` | none | For a model OpenCode offers, keyed `provider/model`: the PNYX model it stands for, its prices in USD per million tokens, or both. Wins over the map. See [Prices](#prices-pnyx-sees) |

Everything else (the URL you save, the mode, the map) is set in the TUI and kept in
OpenCode's storage for this plugin, shared by every session of that server.

## Remote models

Words used here: a **local** model is one OpenCode runs for you, because you have it in
OpenCode (Anthropic, Ollama, any provider you set up). A **remote** model is one PNYX
runs, because your token's routing profile has it, with a key kept in PNYX.

With `"remote": true` in the plugin options, each request of the agent loop goes to PNYX
first, as OpenCode built it, and the plugin tells PNYX which local models you have. Then
one of two things happens:

1. **PNYX picks a local model.** It answers which one, and the request goes on to your
   provider as usual. This is all that can happen when your routing profile has no remote
   model. What a pick of another model does depends on your mode, as above, with one
   difference: the request PNYX answered is already built for the model in use, so a
   switch holds from the prompt's next request.
2. **PNYX picks a remote model.** PNYX runs it and streams its answer back, in your
   provider's format, and that answer is what OpenCode shows and acts on: no local model
   is called. Tool calls work as usual: OpenCode runs the tool and the next request goes
   to PNYX again. The band shows `Remote <model> answered · $<charge>`, and what the
   session spent adds PNYX's exact charge.

If PNYX refuses, fails, or does not start answering within 20 seconds, the request goes
on to your provider. After a failure, the rest of that prompt goes to your provider without
waiting for PNYX again. A 401 or a 402 stops PNYX for the session, as without remote mode.
PNYX takes the Anthropic Messages, OpenAI Chat Completions and OpenAI Responses formats;
a request in any other format goes straight to its provider.

**Which local models PNYX sees.** The same as without remote mode: your models, each under
the PNYX model the map gives it, at the prices in [Prices](#prices-pnyx-sees). Without an
accepted map, the models with a PNYX model of the same name.

## PNYX models

With a token, the plugin also adds PNYX's own models to OpenCode, under the provider PNYX:
`pnyx/PNYX/router` and whatever else your routing profile offers. Nothing goes in
`opencode.json`; they use the token from `opencode auth login pnyx`.

Pick one in `/models` and PNYX does the routing itself: it chooses the model from your
routing profile, runs it with a key kept in PNYX, and charges your balance. Your providers'
keys are not used. The band shows `PNYX ran <model> · $<charge>`, and what the session
spent adds PNYX's charge. The plugin does not ask PNYX for a recommendation on these
requests, since PNYX already chose.

Two things to know, seen with OpenCode 2.6.4: OpenCode titles a new session with the same
model, so the first prompt makes two charged requests; and PNYX does not say how long a
context `PNYX/router` takes, so OpenCode assumes 200000 tokens. Only text goes in.

## Features

### The band

Above the prompt, one band says how PNYX is doing:

```
 PNYX   v0.1.0-rc.1  Status: Connected  Mode: Ask  Model: Gemini 3.1 Pro  Spent: $0.12 · Gemini 3 Flash ×7 · Gemini 3.1 Pro ×3 · Balance: $24.9600
  ↳ Switched Gemini 3.1 Pro → Gemini 3 Flash · 1.2 s · 15 s ago
```

- **Version:** the plugin's version, also on the first line of `/pnyx`.
- **Status:** green when all is well, yellow when something needs you, red when PNYX
  refused the token. When something is missing, the band names what fixes it.
- **Mode and Model:** your mode (Observe blue, Ask amber, Switch fuchsia) and the model
  picked in the TUI, by the name OpenCode gives it.
- **Spent:** what this session's requests cost, as OpenCode counts it, and how many ran
  on each model.
- **Balance:** your PNYX balance, updated with each request.
- **Second line:** what PNYX decided for the last request, how long it took (green up to
  1 s, yellow up to 3 s, red beyond) and how long ago.

A notice pops up only for what changed behind your back: a switch made by `switch`, or
PNYX stopping for the session.

### Ask before switching

In `ask` mode, when PNYX recommends another model, a dialog asks once per prompt, and the
band counts down the 30 seconds:

```
  ↳ Recommends Gemini 3 Flash · switch from Gemini 3.1 Pro? · 24 s
```

- **Switch to Gemini 3 Flash:** this prompt runs on the recommended model.
- **Keep Gemini 3.1 Pro**, Esc, or no answer within 30 seconds: the prompt keeps your model.

Where no TUI shows the question within 2 seconds (`opencode run`, OpenCode Desktop), the
prompt keeps your model without asking. There is no "for the session" choice: in
OpenCode, a session's model also becomes the default for new sessions when your config
sets no `model`.

### What the session spent

`Spent: $0.12 · Gemini 3 Flash ×7 · Gemini 3.1 Pro ×3` is measured, not estimated: the
cost OpenCode reports for each request, from its own prices for the model and the tokens
it used, and how many requests ran on each model. Subagents are not counted. It is
OpenCode's figure, not your provider's bill. In remote mode a remote answer adds PNYX's
exact charge.

### Turning it off

- `/pnyx off`: this session sends nothing to PNYX. `/pnyx on` sends again.
- `/pnyx off project`: this OpenCode project sends nothing, in this and every later
  session. `/pnyx on project` undoes it.

### When the recommended model fails

If the plugin switched a prompt to PNYX's model and that model's provider fails the request
(a rate limit, an overloaded server: an error OpenCode retries), the retry goes back to the
model you had, at once, and the rest of the prompt stays there: "Gemini 3 Flash failed
(rate limit) · back to Gemini 3.1 Pro". The failed model's limit is not yours, so the retry
does not wait, and PNYX is not offered the failed model again until its provider's wait is
over. An error OpenCode does not retry, such as a conversation too long for the model, ends
the prompt as it would without the plugin. When your own model fails, OpenCode retries it as it decided; if it waits a
minute or more, the band says so: "Gemini 3.1 Pro failed (rate limit) · OpenCode retries
in 9 h".

### When PNYX cannot answer

- **Late:** the first request of a prompt waits at most 6 seconds, then goes on unchanged.
- **Rate limited (429):** the band says "Rate limited" and when it will try again, at most
  15 minutes later. Meanwhile requests go on unchanged and no conversation goes to PNYX.
  `/pnyx` tries again at once.
- **Token refused or no balance:** the band says why in PNYX's words ("Token expired",
  "No balance (insufficient budget)") with a pointer to app.pnyxai.com. Requests go on
  unchanged, without waiting, and no trace is recorded for the rest of the session.
- **No PNYX model for your provider:** when none of the models of the provider in use
  stands for a PNYX model, the request goes on unchanged, with no trace, and the band says
  "None of your opencode models stands for a PNYX model · see /pnyx setup".

### Commands

Type them in the TUI's prompt. `/pnyx` completes like any slash command; Enter on the
completion keeps it in the prompt so you can add the rest, and Enter again runs it.

| Command | What it does |
|---|---|
| `/pnyx` | The status in the band's words, with what to do for each missing piece. After a refusal it asks PNYX again |
| `/pnyx setup` | The PNYX URL, whether the API key is set, the mode, and the map of your models to PNYX models |
| `/pnyx setup defaults` | Back to the default URL, mode Ask and the map PNYX proposes. The API key stays |
| `/pnyx mode` | Pick the mode; `/pnyx mode observe\|ask\|switch` sets it directly |
| `/pnyx models` | Which PNYX model stands for each of your models |
| `/pnyx balance` | Your PNYX balance: total, plan and credit |
| `/pnyx off`, `/pnyx on` | Stop or resume sending, for this session |
| `/pnyx off project`, `/pnyx on project` | Stop or resume sending from this project, in later sessions too |

## Prices PNYX sees

PNYX weighs each model partly by its price. The request runs on your model, not on the
PNYX model it is mapped to, so the plugin sends PNYX your model's price: OpenCode's base
price for the model (not its price for long contexts), and the ones you set in `models`
win, each on its own. A price left out is the one PNYX knows for the PNYX model; `0` means free, such
as a model on your own machine. A model you set up yourself often has no price in
OpenCode, so set it in `models`, in USD per million tokens:

```jsonc
"options": {
  "models": {
    // A model on your machine: it stands for qwen3.8-flash and costs nothing.
    "ollama/qwen3.8-flash": { "input": 0, "output": 0, "cache": 0 },
    // A model PNYX does not list under its own name.
    "my-lab/finetune-7b": { "model": "qwen/qwen4-35b-a3b", "input": 0.2, "output": 0.6 },
    // Only the PNYX model.
    "openrouter/deepseek-v4": "deepseek/deepseek-v4.1-flash"
  }
}
```

The prices go in the order input, output, cache read: a price left out ends the list for
that model, so a model with only `output` sends no price at all. When several of your
models stand for one PNYX model, PNYX gets the price of the model in use, else of one of
its provider.

## Development

```bash
bun install
bun test
bun run typecheck
bun run format
```

```bash
OPENCODE_BIN=/path/to/opencode bun run e2e
OPENCODE_BIN=/path/to/opencode bun run e2e:remote
```

`bun test` needs no network and no token: PNYX is a local stub (`test/gateway-stub.ts`).
`bun run e2e` and `bun run e2e:remote` start a real OpenCode with fake Anthropic and Gemini
APIs and the stub, in a throwaway `HOME`, and spend nothing.

To release: set `version` in `package.json`, add its `## X.Y.Z` section to the changelog,
commit to `main`, then push a signed tag `vX.Y.Z` on that commit. CI checks the tag, the
version and the changelog, runs the checks, publishes the GitHub release with that section
as its notes, and moves the `stable` branch, which is what users install. A candidate is
`X.Y.Z-rc.N` (tag `vX.Y.Z-rc.N`, notes from the `## X.Y.Z` section): CI publishes it as a
pre-release and moves only `next`; every release moves `next`.

How it is built and why: [`SPEC.md`](SPEC.md). How to work on it: [`CLAUDE.md`](CLAUDE.md).
To contribute: [`CONTRIBUTING.md`](CONTRIBUTING.md). Changes: [`CHANGELOG.md`](CHANGELOG.md).
To report a security problem: [`SECURITY.md`](SECURITY.md).

## License

Apache-2.0, see [`LICENSE`](LICENSE). A copy or a fork keeps [`NOTICE`](NOTICE) with it.

PNYX and its logo are trademarks of Pnyx AI and are not licensed: a fork must not use
them to name or brand itself.
