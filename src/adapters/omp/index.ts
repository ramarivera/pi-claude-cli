import { createOmpEventNormalizer } from "./plan-limit.js";
import * as OmpAI from "@oh-my-pi/pi-ai";
import type * as OmpCatalog from "@oh-my-pi/pi-catalog/models";
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
  createConfiguredRuntime,
  readRuntimeConfiguration,
} from "../../../entrypoints/runtime.js";
import type { RuntimeConfiguration } from "../../../entrypoints/runtime.js";
import {
  OmpLifecycle,
  nativeWatchdog,
  withSignal,
  type OmpSessionState,
} from "./lifecycle.js";
import type {
  AuthConfig,
  AuthProvider,
  AuthRequestContext,
  ClaudeRuntime,
  NativeToolPolicy,
} from "../../contracts/index.js";
import { payloadForHook, replacePayload, toRequest } from "./request.js";
import {
  notifyRoundUsage,
  projectRound,
  type OmpRoundUsage,
} from "./stream.js";

export type {
  OmpAssistantMessageWithUsage,
  OmpClaudeUsageDetails,
  OmpRoundUsage,
} from "./stream.js";
import { registerNativeTools } from "./native-tools.js";

/** What a host knows when it picks a round's tool mode. */
export interface ToolModeContext {
  sessionId: string;
  cwd: string;
  model: string;
}

export interface OmpAdapterOptions {
  configuration?: RuntimeConfiguration;
  /**
   * Picks each round's tool mode. `read-only` limits Claude Code's own tools
   * to Read, Glob and Grep with its `plan` permission mode. Changing the mode
   * starts a new Claude session for the next round. Default `full`.
   */
  toolMode?: (context: ToolModeContext) => "full" | "read-only";
  /** Replaces the configured runtime; it then owns any native tool policy. */
  runtimeFactory?: (
    configuration: RuntimeConfiguration,
  ) => Promise<ClaudeRuntime>;
  /**
   * Decides every native Claude tool call before it runs (PreToolUse on both
   * transports). Without it no hook is registered, exactly as before.
   */
  nativeToolPolicy?: NativeToolPolicy;
  /**
   * Supplies credentials when a session starts and after each reset. Without
   * it the adapter keeps using the configuration's environment credentials,
   * exactly as before.
   */
  auth?: AuthProvider;
  /**
   * `visible`: each of Claude's own tool calls runs through OMP as the tool
   * `claude_<snake_case name>` (registered here for every enabled native
   * tool), so OMP's approval, vetoes and tool events cover it, and the tool
   * result is Claude's own. Without it native calls stay inside Claude Code.
   */
  nativeToolCalls?: "visible";
  onRoundUsage?: (report: OmpRoundUsage) => void;
}

/** A host-supplied credential is checked before any driver sees it. */
export function validateHostAuth(value: unknown): AuthConfig {
  const auth =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  if (auth?.mode === "claude-login") return { mode: "claude-login" };
  if (auth?.mode !== "api-key")
    throw new Error("Host auth must be claude-login or api-key");
  if (typeof auth.apiKey !== "string" || auth.apiKey.length === 0)
    throw new Error("Host api-key auth requires a nonempty key");
  if (auth.baseUrl === undefined)
    return { mode: "api-key", apiKey: auth.apiKey };
  if (
    typeof auth.baseUrl !== "string" ||
    !URL.canParse(auth.baseUrl) ||
    !["http:", "https:"].includes(new URL(auth.baseUrl).protocol)
  )
    throw new Error("Host api-key auth base URL must be HTTP or HTTPS");
  return { mode: "api-key", apiKey: auth.apiKey, baseUrl: auth.baseUrl };
}
/**
 * Asks the host for credentials when a Claude session generation starts and
 * keeps them for that generation: a resident Claude process can't change its
 * credentials, so a mid-session change would force a rebuild and lose work
 * such as an accepted steering message. After any reset (including a failed
 * round) the next round asks again.
 */
async function resolveHostAuth(
  provider: AuthProvider,
  state: OmpSessionState,
  signal: AbortSignal,
  context: AuthRequestContext,
): Promise<AuthConfig> {
  if (state.hostAuth?.generation === state.generation)
    return state.hostAuth.value;
  const generation = state.generation;
  const value = validateHostAuth(
    await withSignal(Promise.resolve(provider(context)), signal),
  );
  if (state.generation === generation) state.hostAuth = { generation, value };
  return value;
}

/** A host's tool mode is checked before it can select a session. */
function hostToolMode(value: unknown): "full" | "read-only" {
  if (value === "full" || value === "read-only") return value;
  throw new Error("Host tool mode must be full or read-only");
}

export function registerOmpAdapter(
  api: ExtensionAPI,
  options: OmpAdapterOptions = {},
): void {
  // OMP's extension loader re-exports the native catalog from its retained ai root.
  // Type-only catalog import avoids resolving a second catalog in compiled hosts.
  const { getBundledModels } = OmpAI as typeof OmpAI &
    Pick<typeof OmpCatalog, "getBundledModels">;
  if (typeof getBundledModels !== "function")
    throw new Error("OMP native extension catalog export is unavailable");
  const configured =
    options.configuration ??
    readRuntimeConfiguration(process.env, {
      auth: options.auth ? "host" : "environment",
    });
  const configuration: RuntimeConfiguration =
    options.nativeToolCalls === "visible"
      ? {
          ...configured,
          settings: { ...configured.settings, nativeToolCalls: "host" },
        }
      : configured;
  const hostAuth = (
    state: OmpSessionState,
    signal: AbortSignal,
    context: AuthRequestContext,
  ) => resolveHostAuth(options.auth!, state, signal, context);
  const lifecycle = new OmpLifecycle(() =>
    options.runtimeFactory
      ? options.runtimeFactory(configuration)
      : createConfiguredRuntime(
          configuration,
          {
            nativeToolPolicy: options.nativeToolPolicy,
          },
          createOmpEventNormalizer,
        ),
  );
  if (options.nativeToolCalls === "visible")
    registerNativeTools(api, configuration.settings.claudeTools, () =>
      lifecycle.runtime(),
    );
  lifecycle.register(api);
  api.registerProvider("pi-claude-cli", {
    api: "pi-claude-cli",
    baseUrl: "claude-runtime://local",
    apiKey: "claude-runtime-owned",
    authHeader: false,
    models: getBundledModels("anthropic")
      .filter(
        (model) => model.contextWindow !== null && model.maxTokens !== null,
      )
      .map((model) => ({
        id: model.id,
        name: `${model.name} (Claude runtime)`,
        reasoning: model.reasoning,
        thinking: model.reasoning ? model.thinking : undefined,
        input: [...model.input],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: model.contextWindow!,
        maxTokens: model.maxTokens!,
      })),
    streamSimple(model, context, streamOptions = {}) {
      const output = createAssistantMessageEventStream();
      void (async () => {
        let state: OmpSessionState | undefined;
        let ownsRound = false;
        const roundOwner = Symbol("OMP provider round");
        let generation: number | undefined;
        let timeoutError: Error | undefined;
        let watchdog: ReturnType<typeof nativeWatchdog> | undefined;
        let roundId: string | undefined;
        let usageReported = false;
        try {
          state = lifecycle.session(streamOptions);
          if (state.active)
            throw new Error(
              "Concurrent OMP provider rounds for one logical agent aren't supported",
            );
          state.active = true;
          state.roundOwner = roundOwner;
          ownsRound = true;
          await state.cleanup;
          const toolMode = options.toolMode
            ? hostToolMode(
                options.toolMode({
                  sessionId: state.hostSessionId,
                  cwd: streamOptions.cwd ?? state.cwd,
                  model: model.id,
                }),
              )
            : undefined;
          // A mode change ends the resident Claude session first, so the next
          // session starts from the host transcript (including any accepted
          // correction) under the new mode instead of failing its resume.
          if (
            toolMode !== undefined &&
            state.toolMode !== undefined &&
            state.toolMode !== toolMode
          ) {
            state.toolMode = undefined;
            await lifecycle.invalidate(state, "reset");
          }
          if (toolMode !== undefined) state.toolMode = toolMode;
          generation = state.generation;
          const signal = lifecycle.bindAbort(state, streamOptions.signal);
          if (signal.aborted)
            throw new Error("OMP provider round was aborted before it started");
          const active = state;
          watchdog = nativeWatchdog(state.context, streamOptions, (error) => {
            timeoutError = error;
            active.controller?.abort(error);
            void lifecycle.invalidate(active, "reset").catch(() => {
              /* Cleanup is retained in active.cleanup. */
            });
          });
          const auth = options.auth
            ? await hostAuth(state, signal, {
                sessionId: state.hostSessionId,
                cwd: streamOptions.cwd ?? state.cwd,
                model: model.id,
              })
            : configuration.auth;
          const request = toRequest(
            model,
            context,
            { ...streamOptions, signal },
            {
              ...configuration,
              auth,
              ...(toolMode
                ? { settings: { ...configuration.settings, toolMode } }
                : {}),
            },
            { ...state.identity },
            state.cwd,
          );
          roundId = request.roundId;
          const replacement = await withSignal(
            Promise.resolve(
              streamOptions.onPayload?.(
                payloadForHook(request),
                model,
                request.signal,
              ),
            ),
            request.signal,
          );
          const ownedRuntime = await withSignal(
            lifecycle.runtime(state),
            request.signal,
          );
          if (
            state.retired ||
            generation !== state.generation ||
            request.signal?.aborted
          )
            throw new Error(
              "OMP provider round was invalidated before runtime initialization",
            );
          const activeState = state;
          const source = projectRound(
            model,
            replacePayload(request, replacement),
            {
              ...streamOptions,
              signal: request.signal,
              onResponse: (response, responseModel, signal) =>
                streamOptions.onResponse?.(
                  {
                    ...response,
                    headers: {
                      ...response.headers,
                      "x-pi-claude-call-scope": activeState.disposable
                        ? "auxiliary"
                        : "session",
                    },
                  },
                  responseModel,
                  signal,
                ),
            },
            ownedRuntime,
            {
              driver: configuration.driver,
              mainSession:
                !activeState.disposable &&
                activeState.context.agent.kind === "main",
              claudeSessionId: activeState.claudeSessionId,
              restoration:
                !activeState.claudeSessionId &&
                request.input.kind === "prompt" &&
                request.transcript.length > 1
                  ? "user-history-replay"
                  : "runtime-managed",
              activity: () => watchdog?.touch(),
              failure: () => timeoutError,
              observe: (event) => lifecycle.observe(api, activeState, event),
              onRoundUsage: options.onRoundUsage
                ? (report) => {
                    usageReported = true;
                    notifyRoundUsage(options.onRoundUsage, report);
                  }
                : undefined,
              terminal: async (reason) => {
                watchdog?.stop();
                if (activeState.roundOwner === roundOwner)
                  activeState.active = false;
                activeState.parked = reason === "toolUse";
                if (!activeState.parked) {
                  lifecycle.detach(activeState);
                  if (!activeState.disposable)
                    activeState.context.ui.setStatus(
                      "pi-claude-cli-progress",
                      undefined,
                    );
                }
                if (
                  (reason === "error" || reason === "aborted") &&
                  generation === activeState.generation
                )
                  await lifecycle.invalidate(
                    activeState,
                    reason === "aborted" ? "abort" : "reset",
                  );
                if (activeState.disposable)
                  await lifecycle.closeState(activeState);
              },
            },
          );
          for await (const event of source) output.push(event);
          output.end(await source.result());
        } catch (error) {
          const reason =
            !timeoutError &&
            (streamOptions.signal?.aborted || state?.controller?.signal.aborted)
              ? "aborted"
              : "error";
          if (state && ownsRound && generation === state.generation) {
            try {
              await lifecycle.invalidate(
                state,
                reason === "aborted" ? "abort" : "reset",
              );
            } catch {
              /* Stream preserves the triggering error; cleanup remains tracked. */
            }
          }
          if (state?.disposable && ownsRound) {
            try {
              await lifecycle.closeState(state);
            } catch {
              /* Cleanup failure stays owned by the host lifecycle and native diagnostics. */
            }
          }
          if (!usageReported) {
            usageReported = true;
            notifyRoundUsage(options.onRoundUsage, {
              roundId: roundId ?? "",
              reason,
              model: model.id,
              costKnown: false,
            });
          }
          output.push({
            type: "error",
            reason,
            error: {
              role: "assistant",
              content: [],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  total: 0,
                },
              },
              stopReason: reason,
              errorMessage:
                timeoutError?.message ??
                (error instanceof Error
                  ? error.message
                  : "Claude OMP adapter failed"),
              timestamp: Date.now(),
            },
          });
          output.end();
        } finally {
          watchdog?.stop();
          if (state && ownsRound && state.roundOwner === roundOwner) {
            state.active = false;
            state.roundOwner = undefined;
          }
        }
      })();
      return output;
    },
  });
}
