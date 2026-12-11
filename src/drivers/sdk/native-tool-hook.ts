import type { HookInput, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import type {
  DriverSessionRequest,
  InteractionRequest,
  InteractionResponse,
} from "../../contracts/index.js";
import { hostToolName } from "../host-tool-prompt.js";
import { nativeToolOwner, preToolUseOutput } from "../native-tool-gate.js";
import { jsonObject } from "./json.js";

export interface NativeToolHookContext {
  request: DriverSessionRequest;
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

/** PreToolUse for a native call on the SDK transport: the host decides; host MCP calls pass. */
export async function nativeToolHook(
  context: NativeToolHookContext,
  input: HookInput,
  toolUseId: string | undefined,
  signal: AbortSignal,
): Promise<HookJSONOutput> {
  if (input.hook_event_name !== "PreToolUse") return {};
  const id = toolUseId ?? input.tool_use_id;
  if (!id) throw new Error("PreToolUse requires an authoritative tool ID");
  if (
    context.request.tools.some(
      (tool) => hostToolName(tool.name) === input.tool_name,
    )
  )
    return preToolUseOutput({ behavior: "allow" });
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
