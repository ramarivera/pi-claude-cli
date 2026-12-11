# Host controls for Claude's own tools and credentials

An embedding host that lets Claude Code's own tools do the work (`PI_CLAUDE_INTERNAL_TOOLS`) today gets no say over them: every enabled native tool is auto-allowed (`src/core/runtime.ts` `permission()`), native calls reach the host only as a diagnostic observation, there is no read-only turn, and API-key credentials must be in the environment when the extension loads.

This change adds opt-in host controls. Without them, behaviour stays exactly as today.

- Runtime credentials: the OMP adapter accepts an auth provider called when a Claude session starts and again after each reset; `readRuntimeConfiguration` can skip environment credentials when the host supplies them.
- Native tool decisions: an opt-in host handler decides allow or deny for every native tool call before it runs, on both transports, with the round's context.
- Native tool visibility: each native call (real name, stable id, input, then its result) reaches the host through its own tool-event stream.
- Read-only turns: a host-selectable mode that restricts a turn to read-only tools and Claude Code's `plan` permission mode.
- Type declarations: the package ships `.d.ts` files for every export, so a host with stricter compiler options than the plugin's doesn't type-check the plugin's sources.
- Model listing: a host can ask which models the installed Claude Code offers without sending a prompt.

No new runtime dependency. Publishing, tags and releases are outside this change.
