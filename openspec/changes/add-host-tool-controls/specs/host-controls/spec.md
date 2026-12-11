## ADDED Requirements

### Requirement: Host-supplied credentials per session

The OMP adapter SHALL accept an optional auth provider. When present, the adapter SHALL call it when a host session's Claude session starts and again after every reset, with the host session id, working directory and model, validate the result before any driver sees it, and use it for every round of that session. The lookup SHALL count against the host's first-event timeout. Without a provider, the adapter SHALL keep using the configuration's environment credentials unchanged.

#### Scenario: Credentials supplied at run time

- **WHEN** a host registers the adapter with an auth provider, a first round fails and two more rounds follow
- **THEN** the provider is called for the first session and again after the reset, and the last two rounds share the second credential

#### Scenario: Lookup never settles

- **WHEN** the provider never returns and the host's first-event timeout expires
- **THEN** the round fails with the timeout and no runtime round starts

#### Scenario: No environment credentials needed

- **WHEN** the configuration is read in host-auth mode with `PI_CLAUDE_AUTH=api-key` and no `ANTHROPIC_API_KEY`
- **THEN** reading succeeds and the environment credentials aren't used

#### Scenario: Invalid host credentials

- **WHEN** the provider returns an api-key credential with an empty key or a non-HTTP base URL
- **THEN** the round fails with a readable error and no runtime round starts
