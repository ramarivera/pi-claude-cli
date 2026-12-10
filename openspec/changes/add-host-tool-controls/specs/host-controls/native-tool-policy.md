## ADDED Requirements

### Requirement: Host decision for every native tool call

When a host supplies a native tool policy, both transports SHALL register a PreToolUse hook and ask the policy before every native (non-host) tool call runs, including calls Claude Code would not ask permission for. The policy SHALL receive the call (id, name, input), its owner (`claude` or `subagent`, with the agent id when Claude Code supplies one) and the round without credentials. A deny SHALL reach Claude with the host's reason. A timeout, cancellation, closed session, thrown error or missing decision SHALL deny. Without a policy no hook SHALL be registered.

#### Scenario: Denied write

- **WHEN** the policy denies a `Bash` call
- **THEN** the command does not run and Claude receives the host's reason

#### Scenario: Call Claude Code would not ask about

- **WHEN** Claude calls `Glob` inside the working directory
- **THEN** the policy is still asked before it runs

#### Scenario: No policy

- **WHEN** the host supplies no policy
- **THEN** sessions start with no PreToolUse hook, exactly as before
