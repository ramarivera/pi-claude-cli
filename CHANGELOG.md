# Changelog

## 0.7.0

- A final OMP error now reports a Claude subscription plan limit only when Claude Code's own refusal for that exact turn confirms it. Ambiguous evidence adds nothing.
- Both drivers keep a confirmed plan refusal and its usage through late replies, history, tool progress and terminal accounting, without inventing calls or replaying the prompt.
- Prepare matching npm, Hermes worker and Python distribution versions at 0.7.0.

## 0.6.0

Opt-in controls for hosts that embed the runtime. Without them, behaviour is unchanged.

- Environment allowlist: `inheritEnvironment: false` starts Claude Code with only the environment the host passes, on both drivers.
- `systemPromptMode: "append-preset"` appends the host prompt to Claude Code's own preset instead of replacing it.
- `spawnProcess` lets a host wrap or supervise the Claude Code process on both drivers.
- Usage keeps per-call figures, `modelUsage` and abort counts.
- OMP hosts can supply credentials when each Claude session starts (`OmpAdapterOptions.auth`, with `readRuntimeConfiguration(env, { auth: "host" })`) instead of reading them from the environment at load.
- `nativeToolPolicy` decides every one of Claude Code's own tool calls before it runs, on both drivers, with the call's owner and subagent id.
- Claude Code's own tool calls and results are reported as `native_tool_use` and `native_tool_result` driver events.
- `toolMode` per round: `read-only` offers only Read, Glob and Grep and starts Claude Code in its `plan` permission mode.
- `nativeToolCalls: "visible"` runs Claude Code's own tool calls through OMP's tool pipeline as `claude_<name>` tools, so OMP approvals, vetoes and tool events cover them.
- `listClaudeModels` lists the models the installed Claude Code offers, on either driver, without sending a prompt.
- Offline tests no longer depend on the shell's Claude or Anthropic settings.
- Prepare matching npm, Hermes worker and Python distribution versions at 0.6.0.

## 0.5.1

- Accept Claude Code `>=2.1.285 <2.2.0` and Pi `>=0.99.1 <0.100.0` without exact-version pins. Older or malformed versions still fail clearly before inference or registration.
- Accept newer stable releases with one warning per component per process. Set `PI_CLAUDE_CLI_STRICT_VERSION=1` to reject versions above the supported range.
- Widen Pi peers to the supported range. Keep OMP peers at `^18.8.6`, tested development versions pinned, and Agent SDK 0.3.285 paired with its bundled runtime.
- Prepare matching npm, Hermes worker and Python distribution versions at 0.5.1.
