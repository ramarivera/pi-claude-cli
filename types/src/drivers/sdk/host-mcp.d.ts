import type { DriverEventPayload, HostToolResult, ToolDefinition } from "../../contracts/index.js";
import { DrainingMcpServer } from "./draining-server.js";
export { HOST_MCP_NAME } from "../host-tool-prompt.js";
export declare const TOOL_USE_ID_META = "claudecode/toolUseId";
/** SDK requires a McpServer instance, but native JSON schemas use its protocol Server. */
export declare class HostMcpBridge {
    private readonly timeoutMs;
    private readonly emit;
    readonly server: DrainingMcpServer;
    private readonly tools;
    private readonly pending;
    private readonly early;
    private readonly completed;
    private closed;
    private closing?;
    constructor(tools: readonly ToolDefinition[], timeoutMs: number, emit: (event: DriverEventPayload) => void);
    ownsPermission(toolName: string, provenance?: {
        name: string;
        source: string;
    }): boolean;
    private failure;
    private park;
    deliver(results: readonly HostToolResult[]): void;
    cancel(reason: string): void;
    close(): Promise<void>;
    forceClose(): Promise<void>;
}
