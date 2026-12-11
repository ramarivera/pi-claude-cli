import { type AssistantMessage, type Api, type Model } from "@earendil-works/pi-ai";
import type { ClaudeRoundEvent, ToolDefinition } from "../../contracts/index.js";
export declare class PiProjection {
    private tools;
    readonly stream: import("@earendil-works/pi-ai").AssistantMessageEventStream;
    message: AssistantMessage;
    private started;
    private terminal;
    private readonly positions;
    private readonly ended;
    private readonly hostCalls;
    constructor(model: Model<Api>, tools: readonly ToolDefinition[]);
    setTools(tools: readonly ToolDefinition[]): void;
    private start;
    private block;
    private reconcile;
    private end;
    private hostCall;
    accept(round: ClaudeRoundEvent): void;
    fail(error: unknown, reason?: "error" | "aborted"): void;
    finish(): void;
}
