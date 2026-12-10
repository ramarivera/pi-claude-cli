# Tasks: read-only turns

- [x] `RuntimeSettings.toolMode` (`full` default, `read-only`); `effectiveSettings` keeps only enabled Read, Glob and Grep and drops user MCP servers.
- [x] The runtime opens sessions with the effective settings and denies other permission prompts in a read-only turn.
- [x] CLI `--permission-mode plan`, SDK `permissionMode: "plan"`, only in read-only turns.
- [x] OMP `toolMode(context)` per round, synchronous so it can't delay the first-event watchdog; an unknown value fails the round.
- [x] Tests fail before the change; offline proof on OMP 18.20.0 with Claude Code 2.1.332, `sdk` and `cli`.
