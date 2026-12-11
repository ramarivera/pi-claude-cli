# Tasks

- [x] Runtime credentials: `OmpAdapterOptions.auth` provider per session generation (asked again after a reset), counted against the first-event timeout, validation, `readRuntimeConfiguration(env, { auth: "host" })`; tests fail before the change.
- [ ] Native tool decisions on both transports (PreToolUse-equivalent), opt-in, default unchanged.
- [ ] Native tool calls and results surfaced on the host's tool-event stream.
- [ ] Read-only turn mode.
- [ ] Offline proof per feature: OMP 18.20.0 with Claude Code 2.1.332, `sdk` and `cli`, against a local fake endpoint.
