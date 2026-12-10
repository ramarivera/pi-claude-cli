## ADDED Requirements

### Requirement: Claude's own tool calls run through the host's tool pipeline

When a host enables visible native calls, each of Claude's main-context native tool calls SHALL end the round as a host tool call named `claude_<snake_case native name>`, with Claude's tool use id and input, and SHALL be held at PreToolUse until the host runs it. Running it SHALL allow the native call and report Claude's own result as the host tool result. A host error result SHALL deny the native call with that text. The same Claude turn SHALL continue in the next round.

#### Scenario: Native command shown by the host

- **WHEN** Claude runs `Bash` `echo visible-proof` with visible native calls on OMP
- **THEN** OMP emits `tool_execution_start` for `claude_bash` with that command and `tool_execution_end` with `visible-proof`, and the turn completes

#### Scenario: Host veto

- **WHEN** another OMP extension blocks `claude_bash`
- **THEN** the native command doesn't run and Claude receives the host's reason
