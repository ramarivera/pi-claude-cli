import type { HostRoundRequest, RuntimeSettings, InteractionRequest, InteractionResponse, NativeToolPolicy } from "../contracts/index.js";
type ToolUseRequest = Extract<InteractionRequest, {
    kind: "tool-use";
}>;
/** The host's policy decides; a missing policy, a throw or a malformed answer denies. */
export declare function decideNativeTool(request: ToolUseRequest, round: HostRoundRequest, policy: NativeToolPolicy | undefined, signal?: AbortSignal): Promise<InteractionResponse>;
/**
 * Pending host decisions for one Claude session. A decision isn't part of the
 * session's cleanup: when the driver cancels the interaction (its deadline,
 * Claude cancelling the hook, or the session closing) the policy's signal is
 * aborted and a late answer is dropped instead of being sent.
 */
export declare class NativeToolDecisions {
    private readonly policy;
    /** Sends a live decision; its own write failures still fail the session. */
    private readonly answer;
    private readonly pending;
    constructor(policy: NativeToolPolicy | undefined, 
    /** Sends a live decision; its own write failures still fail the session. */
    answer: (response: InteractionResponse, request: ToolUseRequest) => void);
    start(request: ToolUseRequest, round: HostRoundRequest): void;
    /** The driver stopped waiting (its deadline or Claude's cancel): it denies. */
    cancel(requestId: string): ToolUseRequest | undefined;
    cancelAll(): void;
}
/** The gate follows the runtime's policy only: a host-set flag can't turn it on. */
export declare function gateSettings(settings: RuntimeSettings, hasPolicy: boolean): RuntimeSettings;
export {};
