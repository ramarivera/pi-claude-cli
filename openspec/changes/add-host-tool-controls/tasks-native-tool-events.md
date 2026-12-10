# Tasks: native tool call events

- [x] `native_tool_use` (id, name, complete input, owner) from the assistant message, once per call, both transports through the shared normalizer.
- [x] `native_tool_result` (text and image content, `isError`) for reported calls, once.
- [x] Subagent native events reach the round like observations.
- [x] Synthetic protocol fixtures updated; new tests fail before the change; offline proof with Claude Code 2.1.332, `sdk` and `cli`.
- [ ] OMP: surface these calls on OMP's own tool-execution events (follow-up).
