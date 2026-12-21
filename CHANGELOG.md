# Changelog

## 0.1.0

First public release, ported from the PNYX mod for Claude Code. Needs OpenCode 2.6.4.

- For each request of OpenCode's agent loop, PNYX recommends one of your OpenCode models
  and records a trace with tokens and times.
- A model map from your OpenCode models to PNYX's: each one stands for the PNYX model of
  its name, or the closest one of its line, size and generation once you accept it.
  Several of your models may stand for one PNYX model. Only the models of the request's
  provider are declared, at OpenCode's base prices, since OpenCode moves a request only
  inside its provider.
- Three modes: observe, ask (the default; an unanswered question keeps your model after
  30 seconds) and switch. A decision holds for the whole prompt, and only its first
  request waits for PNYX, at most 6 seconds.
- When the model the plugin switched to fails (a rate limit, an overloaded server), the
  retry goes back to your model at once, and that model is not offered to PNYX again
  until its provider's wait is over; a long wait on your own model is shown.
- Remote mode, off by default (`"remote": true`): each request of the agent loop goes to
  PNYX as OpenCode built it. When the routing profile has a remote model and PNYX picks
  it, PNYX runs it and its answer goes to the chat with no local call, tool calls
  included. Otherwise the request goes on to its provider.
- PNYX's own models (`PNYX/router` and whatever the routing profile offers) under a PNYX
  provider in `/models`, set up by `opencode auth login pnyx` alone: PNYX routes, runs and
  charges them, and the band shows what ran and its charge.
- A band above the TUI's prompt with the version, status, mode, model, balance, what the
  session spent at OpenCode's cost, and the last decision.
- The token is given once with `opencode auth login pnyx` and kept by OpenCode; a token
  set, changed or removed is checked at the next prompt, with no restart. `PNYX_TOKEN` in the
  environment works too.
- Secrets with a known shape are replaced by `[redacted]` before the conversation goes to
  PNYX.
- `/pnyx`, `/pnyx setup`, `/pnyx setup defaults`, `/pnyx models`, `/pnyx mode`,
  `/pnyx balance`, `/pnyx off`, `/pnyx on`, and `/pnyx off project` / `on project`.
- Options: `token` (a fallback, as `{file:…}` or `{env:…}`, never as is), `url`,
  `remote`, and `models` for the PNYX model and prices of each local model.
