import type {
  RuntimeSettings,
  HostToolCall,
  HostToolResult,
  NativeToolDecision,
} from "../contracts/index.js";

/**
 * The host tool name a native Claude tool is shown under when native calls are
 * projected to the host: `claude_` plus the snake-case native name, for
 * example `Bash` -> `claude_bash`, `NotebookEdit` -> `claude_notebook_edit`.
 */
export function nativeToolCallName(name: string): string {
  return `claude_${name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase()}`;
}

/** Whether a host call name is a projected native call in these settings. */
export function projectedNativeName(
  settings: RuntimeSettings,
  name: string,
): boolean {
  return (
    settings.nativeToolCalls === "host" &&
    settings.claudeTools.some((tool) => nativeToolCallName(tool) === name)
  );
}

interface Parked {
  call: HostToolCall;
  resolve: (decision: NativeToolDecision) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Native calls held at Claude's PreToolUse hook while the host runs their
 * projected host call. A successful host result allows the native call; an
 * error result denies it with the result's text. Each call settles once:
 * later results for it are accepted and ignored.
 */
export class ProjectedNativeCalls {
  private readonly parked = new Map<string, Parked>();
  private readonly settled = new Set<string>();

  park(
    call: HostToolCall,
    timeoutMs: number,
    announce: (call: HostToolCall) => void,
  ): Promise<NativeToolDecision> {
    if (this.parked.has(call.id) || this.settled.has(call.id))
      return Promise.resolve({
        behavior: "deny",
        message: "Duplicate native tool call",
      });
    return new Promise((resolve) => {
      const timer = setTimeout(
        () =>
          this.settle(call.id, {
            behavior: "deny",
            message: "Host tool result deadline exceeded",
          }),
        timeoutMs,
      );
      this.parked.set(call.id, { call, resolve, timer });
      announce(call);
    });
  }

  /** True when the result belongs to a projected native call. */
  deliver(result: HostToolResult): boolean {
    if (this.settled.has(result.toolCallId)) return true;
    const parked = this.parked.get(result.toolCallId);
    if (!parked) return false;
    if (parked.call.name !== result.toolName)
      throw new Error("Tool result name mismatch");
    this.settle(
      result.toolCallId,
      result.isError
        ? {
            behavior: "deny",
            message:
              result.content
                .flatMap((part) => (part.type === "text" ? [part.text] : []))
                .join("\n") || "The host refused this tool call",
          }
        : { behavior: "allow" },
    );
    return true;
  }

  closeAll(reason: string): void {
    for (const id of [...this.parked.keys()])
      this.settle(id, { behavior: "deny", message: reason });
  }

  private settle(id: string, decision: NativeToolDecision): void {
    const parked = this.parked.get(id);
    if (!parked) return;
    clearTimeout(parked.timer);
    this.parked.delete(id);
    this.settled.add(id);
    if (this.settled.size > 4096)
      this.settled.delete(this.settled.values().next().value!);
    parked.resolve(decision);
  }
}

/**
 * Claude's own results for projected native calls, for hosts that release a
 * call early and report its real result from their own tool execution.
 */
export class NativeResultWaiters {
  private readonly projected = new Set<string>();
  private readonly results = new Map<string, HostToolResult>();
  private readonly waiters = new Map<
    string,
    (result: HostToolResult | Error) => void
  >();

  expect(id: string): void {
    this.projected.add(id);
  }

  isProjected(id: string): boolean {
    return this.projected.has(id);
  }

  resolve(id: string, result: HostToolResult): void {
    if (!this.projected.has(id)) return;
    const waiter = this.waiters.get(id);
    if (waiter) {
      this.waiters.delete(id);
      this.projected.delete(id);
      waiter(result);
    } else this.results.set(id, result);
  }

  wait(id: string, signal?: AbortSignal): Promise<HostToolResult> {
    const early = this.results.get(id);
    if (early) {
      this.results.delete(id);
      this.projected.delete(id);
      return Promise.resolve(early);
    }
    return new Promise((resolve, reject) => {
      const abort = () => {
        // The host stopped waiting: a late result for this call is dropped.
        this.waiters.delete(id);
        this.projected.delete(id);
        this.results.delete(id);
        reject(new Error("Native tool result wait was aborted"));
      };
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      this.waiters.set(id, (value) => {
        signal?.removeEventListener("abort", abort);
        if (value instanceof Error) reject(value);
        else resolve(value);
      });
    });
  }

  /** The host acknowledged the call; keep nothing more for it. */
  forget(id: string): void {
    if (this.waiters.has(id)) return;
    this.projected.delete(id);
    this.results.delete(id);
  }

  /** Bookkeeping currently held, for tests and diagnostics. */
  get size(): number {
    return this.projected.size + this.results.size + this.waiters.size;
  }

  fail(id: string, reason: string): void {
    this.projected.delete(id);
    this.results.delete(id);
    const waiter = this.waiters.get(id);
    this.waiters.delete(id);
    waiter?.(new Error(reason));
  }
}
