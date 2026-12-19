# Changelog

## Unreleased

- Remote mode, off by default (`"remote": true`): each request of the agent loop goes to
  PNYX as OpenCode built it, with every local model OpenCode offers declared. When the
  routing profile has a remote model and PNYX picks it, PNYX runs it and its answer goes
  to the chat with no local call, tool calls included. Otherwise the request goes on to
  its provider and a local pick applies from the prompt's next request.
- The model map is of your own OpenCode models, in place of the four Claude rows: each one
  stands for the PNYX model of its name, or the closest one once you accept it, and is
  declared to PNYX at OpenCode's base prices. Several of your models may stand for one PNYX
  model. A suggestion keeps the line, size and generation of your model. Only the models
  of the request's provider are declared, since OpenCode moves a request only inside its
  provider. A map of the four rows is
  offered again as a new proposal.
- "Spent" is the cost OpenCode reports for each request, under OpenCode's name for the
  model, in place of Claude's list prices.
- `models` option: the PNYX model and prices of each local model, by `provider/model`, in
  both modes.
- When the model the plugin switched to fails (a rate limit, an overloaded server), the
  retry goes back to your model at once, and that model is not declared again until its
  provider's wait is over; a long wait on your own model is shown.
- The end-to-end runs also drive OpenCode with a fake Gemini API, in both modes.

## 0.1.0

First release, ported from the PNYX mod for Claude Code 0.1.0-rc.2. Needs OpenCode 2.6.4.

- For each request of OpenCode's agent loop, PNYX recommends one of four Claude models you
  map to PNYX models, and records a trace with tokens and times.
- Three modes: observe, ask (the default; an unanswered question keeps your model after
  30 seconds) and switch. A decision holds for the whole prompt, and only its first
  request waits for PNYX, at most 6 seconds. A switch stays inside your provider.
- A band above the TUI's prompt with the version, status, mode, model, balance, what the
  session spent at list prices, and the last decision.
- Secrets with a known shape are replaced by `[redacted]` before the conversation goes to
  PNYX.
- `/pnyx`, `/pnyx setup`, `/pnyx setup defaults`, `/pnyx models`, `/pnyx mode`,
  `/pnyx balance`, `/pnyx off`, `/pnyx on`, and `/pnyx off project` / `on project`.
- The token comes from `PNYX_TOKEN` or `{env:…}`/`{file:…}` in the plugin options, never
  from a config file as is; `url` in the options sets the default gateway.
