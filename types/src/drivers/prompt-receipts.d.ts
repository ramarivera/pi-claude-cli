import { randomUUID } from "node:crypto";
/** Pinned native queue admission; writing stdin doesn't prove input was queued. */
export declare class PromptReceipts {
    private readonly observe?;
    private readonly pending;
    private readonly admitted;
    constructor(observe?: ((commandId: string, state: "queued" | "started") => void) | undefined);
    register(timeoutMs: number, commandId?: string): {
        uuid: ReturnType<typeof randomUUID>;
        accepted: Promise<void>;
    };
    handle(packet: unknown): boolean;
    cancel(uuid: string, reason: string): void;
    close(): void;
}
