import type {
  JsonObject,
  NativeToolDecision,
  NativeToolOwner,
} from "../contracts/index.js";

/** The only hook callback the CLI driver registers (PreToolUse, native tool gate). */
export const NATIVE_TOOL_GATE_CALLBACK = "pcc-native-tool-gate";

/** Claude Code's PreToolUse hook output for a host decision, on both transports. */
export function preToolUseOutput(decision: NativeToolDecision) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse" as const,
      permissionDecision: decision.behavior,
      ...(decision.behavior === "deny"
        ? { permissionDecisionReason: decision.message }
        : {}),
    },
  } satisfies JsonObject;
}

/** Who made a native call, from Claude Code's PreToolUse hook input. */
export function nativeToolOwner(input: unknown): {
  owner: NativeToolOwner;
  agentId?: string;
} {
  const agentId =
    typeof input === "object" && input !== null
      ? (input as { agent_id?: unknown }).agent_id
      : undefined;
  return typeof agentId === "string" && agentId
    ? { owner: "subagent", agentId }
    : { owner: "claude" };
}
