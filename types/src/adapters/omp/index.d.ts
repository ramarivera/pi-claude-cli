import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { RuntimeConfiguration } from "../../../entrypoints/runtime.js";
import type { AuthConfig, AuthProvider, ClaudeRuntime, NativeToolPolicy } from "../../contracts/index.js";
import { type OmpRoundUsage } from "./stream.js";
export type { OmpAssistantMessageWithUsage, OmpClaudeUsageDetails, OmpRoundUsage, } from "./stream.js";
/** What a host knows when it picks a round's tool mode. */
export interface ToolModeContext {
    sessionId: string;
    cwd: string;
    model: string;
}
export interface OmpAdapterOptions {
    configuration?: RuntimeConfiguration;
    /**
     * Picks each round's tool mode. `read-only` limits Claude Code's own tools
     * to Read, Glob and Grep with its `plan` permission mode. Changing the mode
     * starts a new Claude session for the next round. Default `full`.
     */
    toolMode?: (context: ToolModeContext) => "full" | "read-only";
    /** Replaces the configured runtime; it then owns any native tool policy. */
    runtimeFactory?: (configuration: RuntimeConfiguration) => Promise<ClaudeRuntime>;
    /**
     * Decides every native Claude tool call before it runs (PreToolUse on both
     * transports). Without it no hook is registered, exactly as before.
     */
    nativeToolPolicy?: NativeToolPolicy;
    /**
     * Supplies credentials when a session starts and after each reset. Without
     * it the adapter keeps using the configuration's environment credentials,
     * exactly as before.
     */
    auth?: AuthProvider;
    /**
     * `visible`: each of Claude's own tool calls runs through OMP as the tool
     * `claude_<snake_case name>` (registered here for every enabled native
     * tool), so OMP's approval, vetoes and tool events cover it, and the tool
     * result is Claude's own. Without it native calls stay inside Claude Code.
     */
    nativeToolCalls?: "visible";
    onRoundUsage?: (report: OmpRoundUsage) => void;
}
/** A host-supplied credential is checked before any driver sees it. */
export declare function validateHostAuth(value: unknown): AuthConfig;
export declare function registerOmpAdapter(api: ExtensionAPI, options?: OmpAdapterOptions): void;
