## ADDED Requirements

### Requirement: Host-supplied credentials per round

The OMP adapter SHALL accept an optional auth provider. When present, the adapter SHALL call it once per provider round with the host session id, working directory and model, validate the result before any driver sees it, and use it as the round's credentials. Without a provider, the adapter SHALL keep using the configuration's environment credentials unchanged.

#### Scenario: Credentials supplied when a round runs

- **WHEN** a host registers the adapter with an auth provider and runs two rounds
- **THEN** the provider is called for each round and each round carries the credentials it returned

#### Scenario: No environment credentials needed

- **WHEN** the configuration is read in host-auth mode with `PI_CLAUDE_AUTH=api-key` and no `ANTHROPIC_API_KEY`
- **THEN** reading succeeds and the environment credentials aren't used

#### Scenario: Invalid host credentials

- **WHEN** the provider returns an api-key credential with an empty key or a non-HTTP base URL
- **THEN** the round fails with a readable error and no runtime round starts
