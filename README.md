<p align="center">
  <img src="assets/icon.svg" width="96" height="96" alt="PNYX">
</p>

<h1 align="center">PNYX for OpenCode</h1>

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
- **Your token stays out of config files.** OpenCode has no masked setting for plugins,
  and `opencode.json` is plain text that a project may commit. Put the token in the
  `PNYX_TOKEN` environment variable, or reference it as `"{env:PNYX_TOKEN}"` or
  `"{file:~/.pnyx-token}"`. Never paste it in a project's `opencode.json`.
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
- **Traces show the PNYX model, not the Claude one.** The request runs on Claude, but the
  trace names the PNYX model mapped to that Claude model, until PNYX can store the real
  one.

## What it does

You map each Claude model (Haiku, Sonnet, Opus, Fable) to one PNYX model. Then, for every
request of the agent loop:

1. The plugin declares your mapped models to PNYX and sends the conversation.
2. PNYX answers which one it recommends, and records a trace.
3. The plugin shows the recommendation and lets the request go on. Only the first request
   of a prompt waits for PNYX, at most 6 seconds; the tool steps that follow go on at once
   and are traced in the background.
4. When the model answers, the plugin completes the trace with tokens and times.

What happens when PNYX recommends another Claude model depends on your mode, set with
`/pnyx mode` or in `/pnyx setup`:

| Mode | What happens |
|---|---|
| `observe` | The recommendation is shown; the model never changes |
| `ask` (default) | A dialog asks once per prompt: switch this prompt, or keep yours. Left unanswered for 30 seconds, it closes and keeps yours |
| `switch` | The prompt goes on with the recommended model, without asking |

A decision holds for the whole prompt, so a prompt that runs many tools changes model at
most once. Each change of model costs a fresh prompt cache on the new model. The switch
stays inside your provider: on `anthropic` Haiku is `claude-haiku-5-5`, on Amazon Bedrock
`eu.anthropic.claude-opus-5-5` becomes `eu.anthropic.claude-haiku-5-5`. If your provider
has no such model, the plugin says so and keeps yours. Your session's own model never
changes.

## Install

You need OpenCode 2.6.4, a PNYX account with a balance, and a token for your routing
profile. Your account is at [app.pnyxai.com](https://app.pnyxai.com).

This plugin is not published yet. Clone it and add its folder to `plugins` in your global
OpenCode config, `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/path/to/pnyx-opencode-mod",
      "options": { "token": "{env:PNYX_TOKEN}" }
    }
  ]
}
```

Then export your token where you start OpenCode, and restart it (`opencode service
restart` if you use the background service):

```bash
export PNYX_TOKEN=…
```

On first start, the TUI proposes a map from PNYX's model ranking. Accept it, or edit it
any time with `/pnyx setup`. More configurations are in [`examples/`](examples).

### Options

| Option | Default | What it does |
|---|---|---|
| `token` | `PNYX_TOKEN` from the environment | Your PNYX token. Use `"{env:PNYX_TOKEN}"` or `"{file:…}"`, never the token itself |
| `url` | `https://gateway.pnyxai.com` | The PNYX URL until `/pnyx setup` saves another. Same rules: `https://`, or `http://` on localhost, no user name |
| `remote` | `false` | Remote mode: PNYX may answer a request with a remote model of your routing profile. See [Remote models](#remote-models) |
| `models` | none | Remote mode only. For a model OpenCode offers, keyed `provider/model`: the PNYX model it stands for, its prices in USD per million tokens, or both. See [Remote models](#remote-models) |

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
   model. What a pick of another model does depends on your mode, as above, with two
   differences: the request PNYX answered is already built for the model in use, so a
   switch holds from the prompt's next request; and a model of another provider is only
   shown, since OpenCode moves a request only inside its provider.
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

**Which local models PNYX sees.** Each model OpenCode offers is declared under the PNYX
model that stands for it: the one you name in `models`, else for a Claude model on the
`anthropic` provider the one your `/pnyx setup` map gives its family, else the PNYX model
of the same name. A model with none is not declared, so PNYX never picks it.

**Prices.** PNYX weighs each local model by its price. The plugin sends OpenCode's prices
for the model when OpenCode has them, and the ones you set in `models` win, each on its
own. A price left out is the one PNYX knows for the model it stands for; `0` means free,
such as a model on your own machine. A model you set up yourself often has no price in
OpenCode, so set it in `models`:

```jsonc
"options": {
  "token": "{env:PNYX_TOKEN}",
  "remote": true,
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
that model, so a model with only `output` sends no price at all.

## Features

### The band

Above the prompt, one band says how PNYX is doing:

```
 PNYX   v0.1.0-rc.1  Status: Connected  Mode: Ask  Model: Opus  Spent: $0.12 · Haiku 7 · Opus 3 · Balance: $24.9600
  ↳ Switched Opus → Haiku · 1.2 s · 15 s ago
```

- **Version:** the plugin's version, also on the first line of `/pnyx`.
- **Status:** green when all is well, yellow when something needs you, red when PNYX
  refused the token. When something is missing, the band names what fixes it.
- **Mode and Model:** your mode (Observe blue, Ask amber, Switch fuchsia) and the model
  picked in the TUI (Haiku green, Sonnet blue, Opus orange, Fable pink).
- **Spent:** what this session's requests cost at Claude's list prices, and how many ran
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
  ↳ Recommends Haiku · switch from Opus? · 24 s
```

- **Switch to Haiku:** this prompt runs on the recommended model.
- **Keep Opus**, Esc, or no answer within 30 seconds: the prompt keeps your model.

Where no TUI shows the question within 2 seconds (`opencode run`, OpenCode Desktop), the
prompt keeps your model without asking. There is no "for the session" choice: in
OpenCode, a session's model also becomes the default for new sessions when your config
sets no `model`.

### What the session spent

`Spent: $0.12 · Haiku 7 · Opus 3` is measured, not estimated: the tokens OpenCode reported
for each request, priced at the list price of the Claude model that answered (see
[Prices](#prices-pnyx-sees)), and how many requests ran on each model. Subagents are not
counted. On a subscription it is what the requests are worth at list price, not what you
pay.

### Turning it off

- `/pnyx off`: this session sends nothing to PNYX. `/pnyx on` sends again.
- `/pnyx off project`: this OpenCode project sends nothing, in this and every later
  session. `/pnyx on project` undoes it.

### When PNYX cannot answer

- **Late:** the first request of a prompt waits at most 6 seconds, then goes on unchanged.
- **Rate limited (429):** the band says "Rate limited" and when it will try again, at most
  15 minutes later. Meanwhile requests go on unchanged and no conversation goes to PNYX.
  `/pnyx` tries again at once.
- **Token refused or no balance:** the band says why in PNYX's words ("Token expired",
  "No balance (insufficient budget)") with a pointer to app.pnyxai.com. Requests go on
  unchanged, without waiting, and no trace is recorded for the rest of the session.

### Commands

Type them in the TUI's prompt. `/pnyx` completes like any slash command; Enter on the
completion keeps it in the prompt so you can add the rest, and Enter again runs it.

| Command | What it does |
|---|---|
| `/pnyx` | The status in the band's words, with what to do for each missing piece. After a refusal it asks PNYX again |
| `/pnyx setup` | The PNYX URL, whether the API key is set, the mode, and the map of Claude models to PNYX models |
| `/pnyx setup defaults` | Back to the default URL, mode Ask and the models PNYX proposes. The API key stays |
| `/pnyx mode` | Pick the mode; `/pnyx mode observe\|ask\|switch` sets it directly |
| `/pnyx models` | Which PNYX model stands for each Claude model |
| `/pnyx balance` | Your PNYX balance: total, plan and credit |
| `/pnyx off`, `/pnyx on` | Stop or resume sending, for this session |
| `/pnyx off project`, `/pnyx on project` | Stop or resume sending from this project, in later sessions too |

## Prices PNYX sees

PNYX scores each model partly by cost. The request runs on Claude, not on the PNYX model a
row is mapped to, so the plugin sends PNYX the list price of the Claude model each row
stands for. The prices live in `src/prices.ts`, the same table as the Claude Code mod.
USD per million tokens:

| Row | Claude model | Context (tokens) | Input | Output | Cache read |
|---|---|---|---|---|---|
| Haiku | `claude-haiku-5-5` | 0 to 100,000 | 0.10 | 0.50 | 0.01 |
| Haiku | `claude-haiku-5-5` | over 100,000 | 0.50 | 2.50 | 0.05 |
| Sonnet | `claude-sonnet-5-5` | any | 2 | 10 | 0.10 |
| Opus | `claude-opus-5-5` | any | 4 | 20 | 0.20 |
| Fable | `claude-fable-5-2` | any | 8 | 40 | 0.20 |

The context length is the input of the session's last answer. Source: Anthropic's list
prices as of 2026-11-03; Haiku's cache reads are assumed at a tenth of input. "Spent" uses
the same table, with cache writes at 1.25 times input.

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
`bun run e2e` and `bun run e2e:remote` start a real OpenCode with a fake Anthropic API and
the stub, in a throwaway `HOME`, and spend nothing.

How it is built and why: [`SPEC.md`](SPEC.md). How to work on it: [`CLAUDE.md`](CLAUDE.md).
Changes: [`CHANGELOG.md`](CHANGELOG.md). To report a
security problem: [`SECURITY.md`](SECURITY.md).

## License

Apache-2.0, see [`LICENSE`](LICENSE). A copy or a fork keeps [`NOTICE`](NOTICE) with it.

PNYX and its logo are trademarks of Pnyx AI and are not licensed: a fork must not use
them to name or brand itself.
