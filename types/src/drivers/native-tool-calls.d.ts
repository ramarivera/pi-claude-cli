import type { RuntimeSettings, HostToolCall, HostToolResult, NativeToolDecision } from "../contracts/index.js";
/**
 * The host tool name a native Claude tool is shown under when native calls are
 * projected to the host: `claude_` plus the snake-case native name, for
 * example `Bash` -> `claude_bash`, `NotebookEdit` -> `claude_notebook_edit`.
 */
export declare function nativeToolCallName(name: string): string;
/** Whether a host call name is a projected native call in these settings. */
export declare function projectedNativeName(settings: RuntimeSettings, name: string): boolean;
/**
 * Native calls held at Claude's PreToolUse hook while the host runs their
 * projected host call. A successful host result allows the native call; an
 * error result denies it with the result's text. Each call settles once:
 * later results for it are accepted and ignored.
 */
export declare class ProjectedNativeCalls {
    private readonly parked;
    private readonly settled;
    park(call: HostToolCall, timeoutMs: number, announce: (call: HostToolCall) => void): Promise<NativeToolDecision>;
    /** True when the result belongs to a projected native call. */
    deliver(result: HostToolResult): boolean;
    closeAll(reason: string): void;
    private settle;
}
/**
 * Claude's own results for projected native calls, for hosts that release a
 * call early and report its real result from their own tool execution.
 */
export declare class NativeResultWaiters {
    private readonly projected;
    private readonly results;
    private readonly waiters;
    expect(id: string): void;
    isProjected(id: string): boolean;
    resolve(id: string, result: HostToolResult): void;
    wait(id: string, signal?: AbortSignal): Promise<HostToolResult>;
    /** The host acknowledged the call; keep nothing more for it. */
    forget(id: string): void;
    /** Bookkeeping currently held, for tests and diagnostics. */
    get size(): number;
    fail(id: string, reason: string): void;
}
