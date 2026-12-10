## ADDED Requirements

### Requirement: Read-only turns

A host SHALL be able to mark a round read-only. A read-only round SHALL offer Claude only the enabled Read, Glob and Grep native tools and no user MCP servers, SHALL start Claude Code in its `plan` permission mode on both transports, and SHALL deny any other native permission request. Host tools are unaffected. Without a mode, behaviour SHALL stay unchanged.

#### Scenario: Read-only round

- **WHEN** the host enables Read, Glob, Grep, Bash, Edit and Write and marks the round read-only
- **THEN** Claude is offered only Read, Glob and Grep, and a Read call runs

#### Scenario: Mode changes between rounds

- **WHEN** the host returns `read-only` for one round and `full` for the next
- **THEN** each round carries its own mode, and the adapter ends the resident session before the changed round, so the new session starts from the host transcript, including an accepted correction
