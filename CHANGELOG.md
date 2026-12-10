# Changelog

## 0.5.2

- Update pinned `@anthropic-ai/claude-agent-sdk` from `0.3.285` to `0.3.341` (paired bundled Claude Code runtime `2.1.341`). When both an external `PI_CLAUDE_EXECUTABLE` and user MCP servers are configured on the SDK transport, the driver probes the executable's `--version` before starting the SDK and falls back to `mcpServersDelivery: "argv"` only when the version is below `2.1.326`; versions `>=2.1.326` and the bundled runtime keep SDK `0.3.333+`'s default `"initialize"` delivery (keeping MCP env/headers off argv), and unparseable/unrunnable version probes fail clearly before starting the SDK.
- Ignore `stream-json` `keep_alive` heartbeat frames (Claude Code `2.1.333+`) and classify `system/session_writes_lost` (Claude Code `2.1.317+`) as a `status` observation in the shared normalizer.
- Raise the `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH` floor from `2048` to `4096` to match Claude Code `2.1.296+`'s raised MCP description default without shrinking user MCP descriptions.
- Pass `permissionMode: "default"` explicitly in the SDK driver and `--permission-mode default` in the CLI driver so host tool calls and explicit native/user-MCP permissions stay on the plugin's permission path across Claude Code `2.1.285` through `2.1.341`.
- Keep the supported Claude Code CLI range at `>=2.1.285 <2.2.0` (which already covers `2.1.285`, `2.1.332`, and `2.1.341`) and add an offline real-binary conformance suite exercising both CLI and SDK transports against a local fake Anthropic HTTP endpoint.
- Prepare matching npm, Hermes worker and Python distribution versions at `0.5.2`.

## 0.5.1

- Accept Claude Code `>=2.1.285 <2.2.0` and Pi `>=0.99.1 <0.100.0` without exact-version pins. Older or malformed versions still fail clearly before inference or registration.
- Accept newer stable releases with one warning per component per process. Set `PI_CLAUDE_CLI_STRICT_VERSION=1` to reject versions above the supported range.
- Widen Pi peers to the supported range. Keep OMP peers at `^18.8.6`, tested development versions pinned, and Agent SDK 0.3.285 paired with its bundled runtime.
- Prepare matching npm, Hermes worker and Python distribution versions at 0.5.1.
