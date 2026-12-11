export declare const HERMES_WORKER_PROTOCOL_VERSION: 1;
export interface WorkerMessage {
    version: typeof HERMES_WORKER_PROTOCOL_VERSION;
    id: string;
    type: "hello" | "round" | "cancel" | "invalidate" | "close" | "shutdown";
    request?: unknown;
    session?: unknown;
    reason?: unknown;
    targetId?: unknown;
}
export declare function parseWorkerInput(line: string): WorkerMessage;
