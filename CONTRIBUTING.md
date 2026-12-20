# Contributing

Issues and pull requests are welcome. For anything larger than a small fix, open an issue
first so we can agree on the approach.

## The loop

```bash
bun test
bun run typecheck
bun run format
```

Run them after every change. Before a release, and after a change to the hooks or the
events, also run `bun run e2e` and `bun run e2e:remote` with `OPENCODE_BIN` set to an
OpenCode 2.6.4 binary. How the plugin works and why: [`SPEC.md`](SPEC.md). The working
rules: [`CLAUDE.md`](CLAUDE.md).

## A pull request

- One change, with its test. A bug fix starts with a test that fails.
- Every feature has its README section and a line in [`CHANGELOG.md`](CHANGELOG.md).
- A change to the band, a dialog or `/pnyx` works in a real TUI.
- CI runs the unit tests, the typecheck and the format check; it must be green.
- Never put a real token or a provider key in code, a test or a log.
