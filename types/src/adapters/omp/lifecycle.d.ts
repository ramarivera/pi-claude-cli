import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ProviderSessionState, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import type { AuthConfig, ClaudeDriverEvent, ClaudeRuntime, HistoryInvalidationReason, HostSessionIdentity } from "../../contracts/index.js";
export interface OmpSessionState {
    identity: HostSessionIdentity;
    hostSessionId: string;
    agentKey: string;
    context: ExtensionContext;
    cwd: string;
    generation: number;
    active: boolean;
    roundOwner?: symbol;
    parked: boolean;
    retired: boolean;
    cleanup: Promise<void>;
    claudeSessionId?: string;
    controller?: AbortController;
    detachAbort?: () => void;
    nativeMaps: Set<Map<string, ProviderSessionState>>;
    nativeKey: string;
    key: string;
    disposable: boolean;
    /** The host-selected tool mode the resident Claude session runs with. */
    toolMode?: "full" | "read-only";
    /** Host-supplied credentials, kept for the session generation they started. */
    hostAuth?: {
        generation: number;
        value: AuthConfig;
    };
}
/** Native OMP provider-session teardown owns only the matching logical agent. */
export declare class OmpLifecycle {
    private readonly factory;
    private readonly sessions;
    private currentContext?;
    private runtimeSlot?;
    private readonly deferredCleanupErrors;
    private api?;
    constructor(factory: () => Promise<ClaudeRuntime>);
    runtime(owner?: OmpSessionState): Promise<ClaudeRuntime>;
    private runtimeForCleanup;
    capture(ctx: ExtensionContext): void;
    private forContext;
    session(options: SimpleStreamOptions): OmpSessionState;
    detach(state: OmpSessionState): void;
    bindAbort(state: OmpSessionState, signal?: AbortSignal): AbortSignal;
    invalidate(state: OmpSessionState, reason: HistoryInvalidationReason): Promise<void>;
    retire(state: OmpSessionState): void;
    closeState(state: OmpSessionState): Promise<void>;
    private reportCleanup;
    observe(api: ExtensionAPI, state: OmpSessionState, event: ClaudeDriverEvent): void;
    register(api: ExtensionAPI): void;
}
/** Await hooks/runtime setup under the same owned round cancellation. */
export declare function withSignal<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T>;
/** OMP clears these managed timers on shutdown; terminal rounds clear them sooner. */
export declare function nativeWatchdog(ctx: ExtensionContext, options: SimpleStreamOptions, expire: (error: Error) => void): {
    touch(): void;
    stop(): void;
};
