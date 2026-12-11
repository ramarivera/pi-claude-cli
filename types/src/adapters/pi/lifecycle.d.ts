import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ClaudeRuntime, HistoryInvalidationReason, HostSessionIdentity } from "../../contracts/index.js";
export interface PiSessionState {
    identity: HostSessionIdentity;
    cwd: string;
    parentId?: string;
    disposable: boolean;
    claudeSessionId?: string;
    active: boolean;
    parked: boolean;
    retired: boolean;
    generation: number;
    cleanup: Promise<void>;
    contextSignal?: AbortSignal;
    controller?: AbortController;
    releaseSignal?: () => void;
}
/** Owns host identity and cancellation; Claude history reconciliation stays in core. */
export declare class PiLifecycle {
    private readonly factory;
    private readonly sessions;
    private currentId?;
    private runtimeSlot?;
    private readonly deferredCleanupErrors;
    constructor(factory: () => Promise<ClaudeRuntime>);
    runtime(): Promise<ClaudeRuntime>;
    private reportDeferredCleanup;
    private disposePending;
    private runtimeForCleanup;
    private create;
    private capture;
    session(providerSessionId?: string): PiSessionState;
    private enqueue;
    detach(state: PiSessionState): void;
    invalidate(state: PiSessionState, reason: HistoryInvalidationReason, branchId?: string): Promise<void>;
    bindAbort(state: PiSessionState, signal?: AbortSignal): AbortSignal;
    closeState(state: PiSessionState): Promise<void>;
    private closeFamily;
    private closeAll;
    register(pi: ExtensionAPI): void;
}
/** Pi's HTTP idle bound becomes a driver-activity idle bound, suspended for host work. */
export declare function idleWatchdog(timeoutMs: number | undefined, timeout: () => void): {
    touch(): void;
    stop(): void;
};
/** Bound native callback/factory waits while retaining handlers for late promise settlement. */
export declare function withSignal<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T>;
