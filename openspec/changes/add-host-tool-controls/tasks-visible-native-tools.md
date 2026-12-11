# Tasks: native calls as host tool executions

- [x] `settings.nativeToolCalls: "host"`: the shared normalizer shows main-context native tool use as host `tool_call` content named `claude_<snake_case>`.
- [x] Both transports hold the call at PreToolUse as a projected host call (`host_tool_request`); a host result allows, an error result denies, timeouts and close deny; later results are ignored.
- [x] `ClaudeRuntime.releaseNativeToolCall(id)` allows a parked projected call early and resolves with Claude's own result.
- [x] OMP `nativeToolCalls: "visible"` registers `claude_<name>` tools with approval tiers, keeps them out of Claude's host tools, and follows OMP's active tool set.
- [x] Tests fail before the change; offline proof on OMP 18.20.0 with Claude Code 2.1.332, `sdk` and `cli`, including an OMP veto.
- [x] README states coverage (main-conversation calls to enabled native tools), the uncovered cases with and without a policy, and the held-call note.
- [x] Native bookkeeping is dropped when the host acknowledges each call (no growth in a long resident session).
- [x] A call the host policy denies leaves the round before the host sees it, and the round ends normally. A batch goes to the host only once every decision is in.
