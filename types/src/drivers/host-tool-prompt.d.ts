import type { DriverSessionRequest } from "../contracts/index.js";
export declare const HOST_MCP_NAME = "host";
export declare function hostToolName(nativeName: string): string;
/** Reconcile native host instructions with Claude's MCP tool namespace. */
export declare function hostToolSystemPrompt(request: Pick<DriverSessionRequest, "systemPrompt" | "tools" | "settings">): string;
