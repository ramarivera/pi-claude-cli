# Tasks: native tool decisions

- [x] `ClaudeRuntimeOptions.nativeToolPolicy` and `OmpAdapterOptions.nativeToolPolicy`; the runtime sets `settings.nativeToolGate` only when a policy exists.
- [x] CLI: PreToolUse registered through `initialize.hooks`, answered through `hook_callback` control requests.
- [x] SDK: PreToolUse registered through `hooks.PreToolUse`.
- [x] Timeouts, cancellation, session close, a throwing policy and a malformed answer all deny; host MCP calls pass without asking.
- [x] Tests fail before the change; offline proof on OMP 18.20.0 with Claude Code 2.1.332, `sdk` and `cli`.
