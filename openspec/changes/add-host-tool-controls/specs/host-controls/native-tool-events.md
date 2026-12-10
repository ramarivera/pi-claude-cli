## ADDED Requirements

### Requirement: Native tool calls and results reach the host

Both transports SHALL report each complete `tool_use` block that isn't an active host tool call once, as a `native_tool_use` driver event with the tool use id, native name, complete input and owner, and SHALL report Claude's result for that call once, as a `native_tool_result` event with its text and image content and error flag. The runtime SHALL forward both to the round's event stream, including subagent calls that the transports receive (child messages arrive only with subagent text forwarding on).

#### Scenario: Native command

- **WHEN** Claude runs its own `Bash` tool
- **THEN** the round's event stream carries `native_tool_use` with the command, then `native_tool_result` with the command's output
