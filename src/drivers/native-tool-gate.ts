import type { JsonObject, NativeToolDecision } from "../contracts/index.js";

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
