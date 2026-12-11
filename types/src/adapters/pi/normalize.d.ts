import { type TranscriptContext, type SimpleStreamOptions, type Model, type Api } from "@earendil-works/pi-ai";
import type { RuntimeConfiguration } from "../../../entrypoints/config.js";
import type { HostRoundRequest, HostSessionIdentity, JsonObject, JsonValue, TranscriptMessage } from "../../contracts/index.js";
export declare function json(value: unknown): JsonValue;
export declare function object(value: unknown): JsonObject;
export declare function normalizeTranscript(context: TranscriptContext): TranscriptMessage[];
export declare function toPiRequest(context: TranscriptContext, model: Model<Api>, options: SimpleStreamOptions, configuration: RuntimeConfiguration, session: HostSessionIdentity, cwd: string, roundId: string): HostRoundRequest;
/** Hooks can change model input, but never credentials, session ownership or cancellation. */
export declare function payloadForHook(request: HostRoundRequest): HostRoundRequest;
export declare function replacementRequest(replacement: unknown, request: HostRoundRequest): HostRoundRequest;
