import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { ClaudeRuntime } from "../../contracts/index.js";
/** The OMP tool names native calls are shown under. */
export declare function nativeToolNames(claudeTools: readonly string[]): Set<string>;
/**
 * Registers one OMP tool per enabled native Claude tool. OMP runs it when
 * Claude's native call is projected into the round, through OMP's own tool
 * pipeline (approval tier, extension `tool_call` vetoes, tool events). Running
 * it allows the native call held at Claude's PreToolUse hook and returns
 * Claude's own result. A call OMP blocks never runs here; its error result
 * denies the native call.
 */
export declare function registerNativeTools(api: ExtensionAPI, claudeTools: readonly string[], runtime: () => Promise<ClaudeRuntime>): void;
