import type { NativeToolDecision, NativeToolOwner } from "../contracts/index.js";
/** The only hook callback the CLI driver registers (PreToolUse, native tool gate). */
export declare const NATIVE_TOOL_GATE_CALLBACK = "pcc-native-tool-gate";
/** Claude Code's PreToolUse hook output for a host decision, on both transports. */
export declare function preToolUseOutput(decision: NativeToolDecision): {
    hookSpecificOutput: {
        permissionDecisionReason?: string | undefined;
        hookEventName: "PreToolUse";
        permissionDecision: "allow" | "deny";
    };
};
/** Who made a native call, from Claude Code's PreToolUse hook input. */
export declare function nativeToolOwner(input: unknown): {
    owner: NativeToolOwner;
    agentId?: string;
};
