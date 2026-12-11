## ADDED Requirements

### Requirement: Model listing without a prompt

A host SHALL be able to ask which models the installed Claude Code offers, on either transport, without sending a prompt. The listing SHALL start Claude Code with the same credentials, environment rules and setting sources a session uses, read the model list from its `initialize` answer, and close it. It SHALL make no model call.

#### Scenario: Listing on either transport

- **WHEN** a host lists models with `driver` `sdk` or `cli`
- **THEN** it gets each model's id, the full id an alias resolves to, its display name, description and effort levels, and Claude Code received only the `initialize` control request

#### Scenario: Claude Code never answers

- **WHEN** Claude Code doesn't answer `initialize` within the timeout, or the host aborts
- **THEN** the listing fails with a readable error and Claude Code is stopped
