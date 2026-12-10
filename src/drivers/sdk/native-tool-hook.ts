import type { HookInput, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import type {
  DriverSessionRequest,
  HostToolCall,
  JsonObject,
} from "../../contracts/index.js";
import { hostToolName } from "../host-tool-prompt.js";
import {
  nativeToolCallName,
  type ProjectedNativeCalls,
} from "../native-tool-calls.js";
import { preToolUseOutput } from "../native-tool-gate.js";
import { jsonObject } from "./json.js";

export interface NativeToolHookContext {
  request: DriverSessionRequest;
  projected: ProjectedNativeCalls;
  emit: (call: HostToolCall) => void;
  askHost: (
    toolUseId: string,
    toolName: string,
    input: JsonObject,
    signal: AbortSignal,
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
  if (request.settings.nativeToolCalls === "host" && !subagent)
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
  return context.askHost(
    id,
    input.tool_name,
    jsonObject(input.tool_input),
    signal,
  );
}
