import type { HostToolCall, NativeToolDecision, DriverSessionRequest, InteractionResponse, JsonObject, UnsequencedClaudeDriverEvent } from "../../contracts/index.js";
/** Current published control nesting, with ownership and explicit failure policy. */
export declare class ControlChannel {
    private readonly session;
    private readonly send;
    private readonly emit;
    private readonly fail;
    private interactions;
    private outgoing;
    private replies;
    private requestBodies;
    private cancelled;
    private counter;
    private closed;
    constructor(session: DriverSessionRequest, send: (packet: unknown) => Promise<void>, emit: (event: UnsequencedClaudeDriverEvent) => void, fail: (message: string) => void);
    request(request: JsonObject, timeoutMs?: number): Promise<JsonObject>;
    /** Returns whether driver, rather than the shared normalizer, owns this packet. */
    handle(packet: unknown): boolean;
    /** PreToolUse for a native call: park it for the host; host MCP calls pass. */
    private hookCallback;
    /** Set by the driver when native calls are projected to the host. */
    projectNativeCall?: (call: HostToolCall) => Promise<NativeToolDecision>;
    /** Hook requests whose policy-allowed call is then projected. */
    private readonly projectAfterPolicy;
    private project;
    private park;
    /** A native call is never left to run because its host decision is missing. */
    private refuse;
    private unsupported;
    private reply;
    answer(response: InteractionResponse): Promise<void>;
    cancelInteractions(reason: string): Promise<void>;
    close(): Promise<void>;
}
