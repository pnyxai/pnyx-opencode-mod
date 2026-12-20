# pnyx-opencode-mod

An OpenCode plugin: PNYX recommends a model for each request and keeps a trace. A port of
`pnyxai/pnyx-claude-mod`. What it does and why: `SPEC.md`. For users: `README.md`.

## How we work

- Small changes, each tested, one at a time.
- Every feature lands with its test. A bug fix starts with a test that fails.
- Tests are deterministic: time comes from the fake clock in `test/harness.ts`, PNYX from
  the stub. A test that fails now and then is a bug: find why before anything else.
- No duplicated code: look for an existing function before writing one.
- Comments only for a reason the code cannot show. No step numbers, no narration.
- No code "for later": the only planned seam is the payload builder (`buildPayload`).
- Facts about PNYX or OpenCode are run or read before they are written down, and
  `SPEC.md` says which. When a fact changes, change `SPEC.md` in the same change.
- Decisions and open questions go in `SPEC.md`.
- Every option has its docs (README "Options") and a config example in `examples/`.
- Match the code style: `bun run format` (prettier `--no-semi --single-quote
  --arrow-parens avoid --print-width 120`).

## Git

- Commit messages: a title plus one short paragraph at most, in English.
- No AI signature, footer or co-author in commits or pull requests.

## Secrets

- Never put a real token in a file, a test or a log; tests use a fake one.
- Every request that carries the token uses `redirect: "manual"`: through `send` in
  `src/http.ts`, or `askRemote` in `src/remote.ts` in remote mode, which needs the answer
  as a stream.
- In remote mode the provider's own request goes to PNYX: only the PNYX token goes with
  it, never the provider's headers or key (`askRemote`, tested in unit tests and
  `bun run e2e:remote`).
- The token comes from `opencode auth login pnyx` (OpenCode's integration store) or
  `PNYX_TOKEN`; never in an `opencode.json` as is. Never `opencode auth login --answer`:
  OpenCode logs its arguments.
- A relay call writes a trace and can cost money: run real ones on purpose only. The
  tests and `bun run e2e` only talk to the stub on 127.0.0.1.

## Test loop

```bash
bun test
```
```bash
bun run typecheck
```
```bash
OPENCODE_BIN=/path/to/opencode bun run e2e
OPENCODE_BIN=/path/to/opencode bun run e2e:remote
```

1. `bun test` and `bun run typecheck` after every change.
2. `bun run e2e` and `bun run e2e:remote` before a release, and after any change to the
   hooks or the events: they run the real OpenCode 2.6.4 service with fake Anthropic and
   Gemini providers and the stub.
3. For the TUI, run OpenCode in a terminal with the plugin in `plugins` (the folder
   path); saving a file reloads the plugin. A change to the band, a dialog or `/pnyx` is
   done when it works in a real TUI, not only when the unit tests pass.

OpenCode is pinned at 2.6.4 (`@opencode/plugin` in `package.json`). Raise it on purpose,
and run all three again.
