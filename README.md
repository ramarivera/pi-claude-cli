# pi-claude-cli

Run Claude through the published `claude -p` runtime or the official Claude Agent SDK, with native entrypoints for [Pi](https://github.com/earendil-works/pi) and [Oh My Pi](https://github.com/can1357/oh-my-pi).

Select the `pi-claude-cli` provider in the host's model picker. CLI is the default driver; set `PI_CLAUDE_DRIVER=sdk` to select the SDK. Both drivers let the official Claude runtime use its own login. The extension doesn't read the host's Anthropic OAuth credentials or construct subscription-authenticated HTTP requests.

## Install the release

```text
pi install npm:@ramarivera/pi-claude-cli@0.5.1
omp plugin install @ramarivera/pi-claude-cli@0.5.1
```

Authenticate with `claude auth login`, restart your host, and select a `pi-claude-cli/...` model. The npm package name is scoped; the provider ID stays `pi-claude-cli`. See [release instructions](docs/releasing.md) and [supported versions](docs/compatibility.md).

## Run from this checkout

Install dependencies with `npm ci`, authenticate the published Claude executable with `claude auth login`, then load the appropriate entrypoint:

```text
pi -e ./index.ts
omp -e ./entrypoints/omp.ts
```

To select SDK in Nushell:

```nu
with-env { PI_CLAUDE_DRIVER: "sdk" } { pi -e ./index.ts }
```

The package manifest exposes `pi.extensions` and `omp.extensions` for each host's package discovery. The root entrypoint loads Pi; `./omp` loads OMP. See [supported versions](docs/compatibility.md).

## Hermes model-provider

`hermes/` contains a separate Hermes plugin registered as `pi-claude-cli`. It runs the compiled Node worker over versioned NDJSON and reuses this repository's core plus the selectable CLI/Agent SDK driver. Hermes still owns its native tools and approvals. The worker stays resident across tool-result calls.

For the published Python distribution, install into the interpreter that runs Hermes, then explicitly download and verify its worker before model calls:

```nu
python -m pip install hermes-claude-bridge==0.5.1
hermes-claude-bridge setup
hermes-claude-bridge status
hermes plugins enable pi-claude-cli
```

The first worker release supports Linux x64 and requires Node >=22.19. See the [Python package guide](python/README.md) for cache ownership, checksums and offline setup. No worker downloads or builds happen on import or inference. API-key authentication is recommended for third-party products; subscription use is subject to Anthropic's terms and isn't an endorsement or ban guarantee.

Alternatively, build and install the local artifact from Nushell:

```nu
$env.HERMES_BUILD_DIR = ($env.HOME | path join "dev" "agentic-scratchpads" "pi-claude-cli" "hermes-provider-build")
npm run typecheck:hermes
npm run build:hermes
let profile_home = ($env.HERMES_HOME? | default ($env.HOME | path join ".hermes"))
^python3 ($env.HERMES_BUILD_DIR | path join "install.py") --artifact $env.HERMES_BUILD_DIR --profile-home $profile_home
with-env { PI_CLAUDE_DRIVER: "sdk" } { hermes --provider pi-claude-cli -m opus }
```

Select `pi-claude-cli` in Hermes's model picker. The SDK route above uses its version-paired official runtime. The shared default CLI driver requires Claude Code 2.1.285 or newer. Versions below 2.2.0 are accepted silently; newer versions warn once and continue. Set `PI_CLAUDE_CLI_STRICT_VERSION=1` to reject versions above the supported range. Pi follows the same policy with `>=0.99.1 <0.100.0`. `PI_CLAUDE_AUTH=api-key` is an explicit billing choice and uses the existing `ANTHROPIC_API_KEY` configuration. The plugin doesn't read Hermes/Pi OAuth credentials or provide subscription usage. The installer refuses an existing provider directory and doesn't change active model or login settings. See [Hermes installation, behavior and limits](hermes/README.md).

## Tools and sessions

Each host supplies its effective tools and native JSON schemas. Claude calls them through the reserved `host` MCP namespace; Pi or OMP executes them, and the correlated results return to the parked Claude request. The runtime keeps a resident process/query across host tool rounds rather than killing Claude at an assistant-message boundary. For a completed batch, the host may execute proposed calls before every MCP handler arrives. The core holds those results until each actual handler matches the completed call's ID, name and arguments.

Native Claude tools are disabled by default. Explicitly configured Claude tools or user MCP servers execute under Claude ownership. They aren't renamed into host tools. OMP keeps its own hashline, apply-patch and replacement edit formats, distinct glob/search tools and timeout units.

The shared core reconciles streaming deltas and assistant snapshots, preserves thinking signatures and attributed progress, and reports result/error boundaries. Host history, tool schemas, cwd, branch and settings determine whether a resident session can continue. Divergent or imported history is rebuilt as labelled user-history replay; this isn't native restoration of private Claude session files. Failed turns don't automatically retry through the other driver.

Both drivers support queued steering at host tool boundaries: supplemental input is admitted by Claude before the original tool results are released. OMP additionally accepts corrections while text streams, transferring its claim only after native queue admission and continuing through the same Claude session without resending the correction. Pi retains its native boundary queue. Active input uses `next` delivery; it doesn't request arbitrary token-generation interruption. See [the versioned steering research](docs/research/claude-steering.md).

## Configuration

Both entrypoints use the same environment settings. Restart/reload the extension after changing them.

| Variable                          | Default        | Meaning                                                                                                  |
| --------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------- |
| `PI_CLAUDE_DRIVER`                | `cli`          | `cli` or `sdk`                                                                                           |
| `PI_CLAUDE_AUTH`                  | `claude-login` | Official login, or explicitly selected `api-key` billing                                                 |
| `PI_CLAUDE_EXECUTABLE`            | Driver default | Published Claude executable path                                                                         |
| `PI_CLAUDE_EFFORT`                | Unset          | Model-supported `low`, `medium`, `high`, `xhigh` or `max`                                                |
| `PI_CLAUDE_MAX_TURNS`             | Unset          | Positive integer Claude turn bound                                                                       |
| `PI_CLAUDE_MAX_OUTPUT_TOKENS`     | Unset          | Positive safe integer output cap per Claude response; combined with the host cap using the smaller value |
| `PI_CLAUDE_MAX_BUDGET_USD`        | Unset          | Positive Claude budget bound                                                                             |
| `PI_CLAUDE_TOOL_TIMEOUT_MS`       | `180000`       | Deadline for dispatch after a completed tool proposal and for parked host results                        |
| `PI_CLAUDE_SHUTDOWN_TIMEOUT_MS`   | `5000`         | Driver shutdown deadline                                                                                 |
| `PI_CLAUDE_INTERNAL_TOOLS`        | `[]`           | JSON array of explicitly enabled Claude tool names                                                       |
| `PI_CLAUDE_MCP_CONFIG`            | Unset          | File containing explicitly configured user `mcpServers`                                                  |
| `PI_CLAUDE_FORWARD_SUBAGENT_TEXT` | `0`            | Set `1` to forward attributed Claude subagent text                                                       |

Login mode rejects inherited API-key, auth-token, endpoint and cloud-provider overrides rather than silently changing authentication or billing. `CLAUDE_CONFIG_DIR` can select the official runtime's existing login configuration. API-key mode requires `ANTHROPIC_API_KEY`; `ANTHROPIC_BASE_URL` is optional in that mode. No token is copied into host auth storage.

### Host decisions for Claude's own tools

An OMP extension that embeds the adapter can decide every native Claude tool call before it runs:

```ts
registerOmpAdapter(api, {
  nativeToolPolicy: ({ call, round }) =>
    call.name === "Bash"
      ? { behavior: "deny", message: "Commands are off for this task" }
      : { behavior: "allow" },
});
```

Both drivers register a PreToolUse hook only when a policy is given, so the policy sees every call, including reads Claude Code wouldn't ask about. `call` carries the native tool use id, name and input. `owner` is `claude` for the main conversation or `subagent` for a Claude subagent, with `agentId` when Claude Code supplies one. `round` is the current round without credentials. A deny reaches Claude with the host's message. A throw, a missing decision, a timeout (`PI_CLAUDE_TOOL_TIMEOUT_MS`) or a closed session denies. The policy's second argument is an `AbortSignal` that fires when the call stops waiting (deadline, Claude cancelling the hook, or the session closing); a decision that arrives after that is dropped. `round.settings.userMcpServers` keeps server names but replaces header and environment values with `[redacted]`. Calls to host tools (`mcp__host__*`) aren't asked about, since the host runs those itself. `createClaudeRuntime({ driver, nativeToolPolicy })` offers the same option to other embedders.

### Claude's own tool calls in the event stream

Both drivers report each of Claude's own tool calls to the embedding runtime. A `native_tool_use` driver event carries the tool use id, the native name, the complete input and the `owner` (`claude` or `subagent`). It is emitted once, from the assistant message that carries the call. A `native_tool_result` event carries Claude's own result (text and images) and `isError`. Both reach the round's event stream as `driver_event`s. `native_tool_use` covers Claude's own tools and user MCP tools. Names in the host MCP namespace (`mcp__host__*`) are never reported as native, even when inactive or used by a subagent. Subagent calls and results only arrive when the transports receive child messages, which needs `PI_CLAUDE_FORWARD_SUBAGENT_TEXT=1`; that setting is off by default.

### Read-only turns

An OMP extension that embeds the adapter can mark rounds read-only:

```ts
registerOmpAdapter(api, {
  toolMode: ({ sessionId, cwd, model }) =>
    planning(sessionId) ? "read-only" : "full",
});
```

A read-only round offers Claude only the enabled `Read`, `Glob` and `Grep` tools, drops user MCP servers, and starts Claude Code in its `plan` permission mode on both drivers, so Claude can't edit files, run commands or start background work. Any other permission request is denied. Host tools are unaffected. The callback is synchronous and runs for every round. When the mode changes, the adapter first ends the resident Claude session, so the next session starts from the host transcript (including an accepted live correction) under the new mode. `RuntimeSettings.toolMode` offers the same choice to other embedders.

### Embedding hosts

An OMP extension that embeds the adapter can register it itself and supply credentials when each Claude session starts, instead of through the environment:

```ts
import {
  readRuntimeConfiguration,
  registerOmpAdapter,
} from "@ramarivera/pi-claude-cli/omp";

registerOmpAdapter(api, {
  configuration: readRuntimeConfiguration(process.env, { auth: "host" }),
  auth: ({ sessionId, cwd, model }) => ({
    mode: "api-key",
    apiKey: currentKey(),
    baseUrl: currentEndpoint(),
  }),
});
```

The provider may be async. It is called when a Claude session starts for a host session, and again after any reset (a failed or aborted round, compaction, a tree change). Rounds inside one session reuse that session's credentials, because a running Claude process can't switch them; changing them mid-session would rebuild the session and lose work such as an accepted steering message. A credential lookup counts against OMP's first-event timeout. In `auth: "host"` mode `PI_CLAUDE_AUTH`, `ANTHROPIC_API_KEY` and `ANTHROPIC_BASE_URL` aren't read. The adapter validates the result before any driver sees it (`claude-login`, or `api-key` with a nonempty key and an optional HTTP(S) base URL); an invalid credential fails the round with a readable error.

The package ships type declarations for every export path (`types/`), so a host type-checks against them instead of the plugin's `.ts` sources and can use stricter compiler options than this repository does. After changing a public type, run `npm run build:types`; the offline suite fails while `types/` is stale.

To show which models the installed Claude Code offers, without sending a prompt:

```ts
import { listClaudeModels } from "@ramarivera/pi-claude-cli/omp";

const models = await listClaudeModels({
  auth: { mode: "claude-login" },
  driver: "sdk", // or "cli"
  signal,
});
// [{ id: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", effortLevels: ["low", ...] }, ...]
```

Claude Code starts with the same credential and environment rules as a session, answers its `initialize` request with the model list, and is closed; no model call is made. The list comes from the installed Claude Code and the settings it reads, so pass the same `settingSources` your sessions use. It doesn't check that the account can use each model. The default timeout is 15 seconds.

### Claude's own tool calls as OMP tool executions

An OMP extension that embeds the adapter can run Claude's own tool calls through OMP's tool pipeline:

```ts
registerOmpAdapter(api, { nativeToolCalls: "visible" });
```

For every enabled native tool (`PI_CLAUDE_INTERNAL_TOOLS`) the adapter registers an OMP tool named `claude_` plus the snake-case native name (`claude_bash`, `claude_read`, `claude_notebook_edit`). The approval tier is `read` for Read, Glob and Grep, `write` for Edit, Write and NotebookEdit, and `exec` for everything else. When Claude calls one of its own tools, the round ends with that OMP tool call, carrying Claude's tool use id and input. Claude's PreToolUse hook holds the native call. OMP then runs the call through its normal pipeline (approval, extension `tool_call` vetoes, `tool_execution_start`/`tool_execution_end`). Running it allows the native call, waits for Claude's own result and returns it as the tool result. If OMP blocks the call, its error result denies the native call with that text. The next round continues the same Claude turn. A deactivated `claude_<name>` tool turns that native tool off for the round.

#### Which calls `visible` covers

| Call                                        | With `visible` alone                              | With `visible` and a `nativeToolPolicy`                                     |
| ------------------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------- |
| Main conversation, tool in the enabled list | OMP runs `claude_<name>` and its pipeline decides | The policy decides first. An allowed call then goes through OMP's pipeline. |
| Subagent call                               | Runs inside Claude Code with no host decision     | The policy decides (`owner: "subagent"`, with `agentId`)                    |
| User MCP tool (`mcp__<server>__*`)          | Runs inside Claude Code with no host decision     | The policy decides                                                          |
| Tool outside the enabled list               | Claude Code doesn't offer it                      | Claude Code doesn't offer it                                                |

A main-conversation call the policy denies never reaches OMP. It leaves the round, Claude receives the policy's reason, and the round ends normally with Claude's text. An OMP host sees no tool event for it. The runtime's round stream still carries its `native_tool_use`, then a `native_tool_result` with `isError` and the reason. The round goes to OMP only after every policy decision in it is in, so OMP gets only the allowed calls of a batch.

For a say on every call, use both options. The policy covers subagent and user MCP calls, and OMP's pipeline covers the main conversation. To leave main-conversation calls to OMP's pipeline alone, have the policy allow them and decide only the rest, using `owner` and the tool name.

#### A call Claude holds behind an earlier result

Claude can run a batch one call at a time. Sometimes a later call's hook doesn't arrive until an earlier host tool's result does, and OMP only sends that result in its next round. When OMP runs such a `claude_<name>` tool and the hook hasn't arrived within 2 seconds, the tool returns a note ("Allowed. Claude runs this call after the earlier calls in its batch…") instead of Claude's output. The call is then allowed when OMP's next round delivers that note, and it is never denied for this reason. In this case only, OMP's `tool_execution_end` doesn't carry Claude's real result. Claude still uses its real result, and the result is still reported as a `native_tool_result` driver event on the runtime's round stream. The OMP adapter doesn't forward that event to OMP's RPC stream or to `pi.events`.

User MCP configuration accepts explicit stdio (`command`, `args`, `env`) or HTTP/SSE (`type`, `url`, `headers`) servers. `host` is reserved. Host settings and implicit user MCP discovery are disabled by default.

## Verification

```text
npm run test:offline
npm run typecheck:pi
npm run typecheck:omp
npm run lint
npm run test:coverage
npm run verify:plan
```

Offline tests don't make authenticated model calls. `npm run test:live` reports four skipped combinations unless `PI_CLAUDE_LIVE_E2E=1`; enabled runs require the actual hosts, official Claude runtime and selected credentials. They consume real account resources. The live harness and its receipts are documented under [live harness and receipts](docs/testing/live-harness.md).

`npm run test:steering` runs offline checks and skips its six actual-host
cases unless `PI_CLAUDE_BOUNDARY_E2E=1`. Set `PI_CLAUDE_BOUNDARY_CASE=omp+cli`
(or another host/driver pair) to select one paid queued-steering case.
These cases default to Sonnet 5.5. Set `PI_CLAUDE_BOUNDARY_INSTALLED=1` with the
inference opt-in to test the actual managed installed release.

## Architecture

```mermaid
flowchart LR
  Pi[Pi entrypoint and adapter] --> Core[Host-neutral session and event core]
  OMP[OMP entrypoint and adapter] --> Core
  Core --> CLI[Resident claude -p driver]
  Core --> SDK[Official Agent SDK driver]
  CLI --> Claude[Published Claude runtime]
  SDK --> Claude
```

The core and drivers import neither host. OMP session state, progress presentation and native formats stay in the OMP adapter; the Pi entrypoint doesn't initialize OMP. OMP exposes attributed progress on `pi-claude-cli:observation` and bounded message/tool correlation diagnostics on `pi-claude-cli:diagnostic`; the diagnostic bus excludes text, tool arguments, schemas and credentials. Routine runtime metadata goes to OMP's native file logger rather than status rows below its prompt bar; genuine errors retain native reporting.

## License

MIT
