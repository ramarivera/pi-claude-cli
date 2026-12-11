import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { ClaudeRuntime } from "../../contracts/index.js";
import { nativeToolCallName } from "../../drivers/native-tool-calls.js";

type ToolDefinition = Parameters<ExtensionAPI["registerTool"]>[0];

const READ_TOOLS = new Set(["Read", "Glob", "Grep"]);
const WRITE_TOOLS = new Set(["Edit", "Write", "NotebookEdit"]);

/** OMP's approval tier for a native Claude tool. */
function approval(name: string): "read" | "write" | "exec" {
  if (READ_TOOLS.has(name)) return "read";
  if (WRITE_TOOLS.has(name)) return "write";
  return "exec";
}

/** The OMP tool names native calls are shown under. */
export function nativeToolNames(claudeTools: readonly string[]): Set<string> {
  return new Set(claudeTools.map(nativeToolCallName));
}

/**
 * Registers one OMP tool per enabled native Claude tool. OMP runs it when
 * Claude's native call is projected into the round, through OMP's own tool
 * pipeline (approval tier, extension `tool_call` vetoes, tool events). Running
 * it allows the native call held at Claude's PreToolUse hook and returns
 * Claude's own result. A call OMP blocks never runs here; its error result
 * denies the native call.
 */
export function registerNativeTools(
  api: ExtensionAPI,
  claudeTools: readonly string[],
  runtime: () => Promise<ClaudeRuntime>,
): void {
  for (const name of claudeTools) {
    const tool = {
      name: nativeToolCallName(name),
      label: `Claude ${name}`,
      description: `Claude Code's own ${name} tool. Claude runs it inside Claude Code; this reports the call and Claude's result.`,
      parameters: {
        type: "object",
        additionalProperties: true,
      } as unknown as ToolDefinition["parameters"],
      loadMode: "essential",
      approval: approval(name),
      async execute(
        toolCallId: string,
        _params: unknown,
        signal?: AbortSignal,
      ) {
        const owner = await runtime();
        if (!owner.releaseNativeToolCall)
          throw new Error("The Claude runtime can't release native calls");
        const result = await owner.releaseNativeToolCall(toolCallId, signal);
        return {
          content: result.content.flatMap((part) =>
            part.type === "text" || part.type === "image" ? [part] : [],
          ),
          isError: result.isError,
        };
      },
    } as unknown as ToolDefinition;
    api.registerTool(tool);
  }
}
