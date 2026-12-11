import type { HookInput, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import type { DriverSessionRequest, HostToolCall, InteractionRequest, InteractionResponse } from "../../contracts/index.js";
import { type ProjectedNativeCalls } from "../native-tool-calls.js";
export interface NativeToolHookContext {
    request: DriverSessionRequest;
    projected: ProjectedNativeCalls;
    emit: (call: HostToolCall) => void;
    /** The SDK session's interaction parking, for a `tool-use` decision. */
    park: (requestId: string, kind: "tool-use", signal: AbortSignal, cancelled: HookJSONOutput, project: (response: InteractionResponse) => HookJSONOutput, request: Extract<InteractionRequest, {
        kind: "tool-use";
    }>) => Promise<HookJSONOutput>;
}
/**
 * PreToolUse for a native call on the SDK transport. Host MCP calls pass. A
 * main-context call is projected to the host when native calls are projected;
 * otherwise the host decides through a `tool-use` interaction, or the call is
 * allowed when no gate is on (a subagent call under projection).
 */
export declare function nativeToolHook(context: NativeToolHookContext, input: HookInput, toolUseId: string | undefined, signal: AbortSignal): Promise<HookJSONOutput>;
