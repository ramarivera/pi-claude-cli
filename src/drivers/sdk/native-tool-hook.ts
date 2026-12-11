import type { HookInput, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import type {
  DriverSessionRequest,
  HostToolCall,
  InteractionRequest,
  InteractionResponse,
} from "../../contracts/index.js";
import { hostToolName } from "../host-tool-prompt.js";
import {
  nativeToolCallName,
  type ProjectedNativeCalls,
} from "../native-tool-calls.js";
import { nativeToolOwner, preToolUseOutput } from "../native-tool-gate.js";
import { jsonObject } from "./json.js";

export interface NativeToolHookContext {
  request: DriverSessionRequest;
  projected: ProjectedNativeCalls;
  emit: (call: HostToolCall) => void;
  /** The SDK session's interaction parking, for a `tool-use` decision. */
  park: (
    requestId: string,
    kind: "tool-use",
    signal: AbortSignal,
    cancelled: HookJSONOutput,
    project: (response: InteractionResponse) => HookJSONOutput,
    request: Extract<InteractionRequest, { kind: "tool-use" }>,
  ) => Promise<HookJSONOutput>;
}

/**
 * PreToolUse for a native call on the SDK transport. Host MCP calls pass. A
 * main-context call is projected to the host when native calls are projected;
 * otherwise the host decides through a `tool-use` interaction, or the call is
 * allowed when no gate is on (a subagent call under projection).
 */
export async function nativeToolHook(
  context: NativeToolHookContext,
  input: HookInput,
  toolUseId: string | undefined,
  signal: AbortSignal,
): Promise<HookJSONOutput> {
  if (input.hook_event_name !== "PreToolUse") return {};
  const { request } = context;
  const id = toolUseId ?? input.tool_use_id;
  if (!id) throw new Error("PreToolUse requires an authoritative tool ID");
  if (request.tools.some((tool) => hostToolName(tool.name) === input.tool_name))
    return preToolUseOutput({ behavior: "allow" });
  const subagent =
    typeof (input as { agent_id?: unknown }).agent_id === "string";
  const projected =
    request.settings.nativeToolCalls === "host" &&
    !subagent &&
    request.settings.claudeTools.includes(input.tool_name);
  // A configured host policy decides first; only an allowed call reaches the
  // host's own tool pipeline.
  if (projected && request.settings.nativeToolGate) {
    const decided = await askPolicy(context, input, id, signal);
    if (!allowed(decided)) return decided;
  }
  if (projected)
    return preToolUseOutput(
      await context.projected.park(
        {
          type: "tool_call",
          id,
          name: nativeToolCallName(input.tool_name),
          arguments: jsonObject(input.tool_input),
        },
        request.settings.toolResultTimeoutMs,
        context.emit,
      ),
    );
  if (!request.settings.nativeToolGate)
    return preToolUseOutput({ behavior: "allow" });
  return askPolicy(context, input, id, signal);
}

function allowed(output: HookJSONOutput): boolean {
  const specific = (output as { hookSpecificOutput?: unknown })
    .hookSpecificOutput as { permissionDecision?: unknown } | undefined;
  return specific?.permissionDecision === "allow";
}

/** The host policy's `tool-use` decision for one native call. */
function askPolicy(
  context: NativeToolHookContext,
  input: Extract<HookInput, { hook_event_name: "PreToolUse" }>,
  id: string,
  signal: AbortSignal,
): Promise<HookJSONOutput> {
  return context.park(
    `pretooluse-${id}`,
    "tool-use",
    signal,
    preToolUseOutput({
      behavior: "deny",
      message: "Host tool decision was cancelled",
    }),
    (response) => {
      if (response.kind !== "tool-use")
        throw new Error("Tool-use response kind mismatch");
      return preToolUseOutput(response.decision);
    },
    {
      kind: "tool-use",
      requestId: `pretooluse-${id}`,
      toolUseId: id,
      toolName: input.tool_name,
      input: jsonObject(input.tool_input),
      ...nativeToolOwner(input),
    },
  );
}
