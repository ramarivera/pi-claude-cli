import type { Context, LiveSteering, Model, SimpleStreamOptions, Tool } from "@oh-my-pi/pi-ai";
import type { RuntimeConfiguration } from "../../../entrypoints/config.js";
import type { ActiveSteeringSource, HostRoundRequest, HostSessionIdentity, JsonObject, JsonValue, ToolDefinition, TranscriptMessage } from "../../contracts/index.js";
export declare function json(value: unknown, label: string): JsonValue;
export declare function jsonObject(value: unknown, label: string): JsonObject;
/** OMP already normalized these effective tools at its provider boundary. */
export declare function normalizeTools(tools?: readonly Tool[]): ToolDefinition[];
export declare function normalizeTranscript(context: Context): TranscriptMessage[];
/** Keep host queue ownership in OMP; the core sees only Claude user content. */
export declare function normalizeActiveSteering(source: LiveSteering): ActiveSteeringSource;
export declare function toRequest(model: Model, context: Context, options: SimpleStreamOptions, configuration: RuntimeConfiguration, session: HostSessionIdentity, cwd: string): HostRoundRequest;
/** Public request observation redacts configured credentials before user hooks run. */
export declare function payloadForHook(original: HostRoundRequest): HostRoundRequest;
/** Hooks may edit useful request data, but can't replace session, auth or settings. */
export declare function replacePayload(original: HostRoundRequest, replacement: unknown): HostRoundRequest;
