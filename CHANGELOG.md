# Changelog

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
