import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
/** Tracks MCP response writes for shutdown, never for Claude tool-use correlation. */
export declare class DrainingMcpServer extends McpServer {
    private readonly requests;
    private readonly waiters;
    connect(transport: Transport): Promise<void>;
    private complete;
    private release;
    drain(): Promise<void>;
}
