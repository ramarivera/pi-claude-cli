import type { AssistantMessage, AssistantMessageEventStream, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import type { CallUsage, ClaudeDriverEvent, ClaudeRuntime, HostRoundRequest, JsonObject, Usage } from "../../contracts/index.js";
export interface OmpClaudeUsageDetails {
    calls?: readonly CallUsage[];
    modelUsage?: JsonObject;
    costUsd?: number;
}
export type OmpAssistantMessageWithUsage = AssistantMessage & {
    claudeUsage?: OmpClaudeUsageDetails;
};
export interface OmpRoundUsage {
    roundId: string;
    reason: AssistantMessage["stopReason"];
    model: string;
    usage?: Usage;
    callUsage?: readonly CallUsage[];
    costKnown: boolean;
}
export interface StreamObservation {
    driver: "cli" | "sdk";
    claudeSessionId?: string;
    restoration?: "runtime-managed" | "user-history-replay";
    activity?(): void;
    failure?(): Error | undefined;
    observe?(event: ClaudeDriverEvent): void;
    onRoundUsage?(report: OmpRoundUsage): void;
    terminal?(reason: AssistantMessage["stopReason"]): void | Promise<void>;
}
export declare function notifyRoundUsage(hook: ((report: OmpRoundUsage) => void) | undefined, report: OmpRoundUsage): void;
/** Every call owns a native host stream; no module-level stream or session state. */
export declare function projectRound(model: Model, request: HostRoundRequest, options: SimpleStreamOptions, runtime: ClaudeRuntime, observation: StreamObservation): AssistantMessageEventStream;
