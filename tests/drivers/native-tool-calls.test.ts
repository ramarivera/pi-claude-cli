import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostToolCall } from "../../src/contracts/index.js";
import {
  NativeResultWaiters,
  nativeToolCallName,
  ProjectedNativeCalls,
  projectedNativeName,
} from "../../src/drivers/native-tool-calls.js";

afterEach(() => {
  vi.useRealTimers();
});

const call = (id: string): HostToolCall => ({
  type: "tool_call",
  id,
  name: "claude_bash",
  arguments: { command: "ls" },
});

describe("projected native calls", () => {
  it.each([
    ["Bash", "claude_bash"],
    ["Read", "claude_read"],
    ["NotebookEdit", "claude_notebook_edit"],
    ["TodoWrite", "claude_todo_write"],
    ["WebFetch", "claude_web_fetch"],
  ])("shows %s as %s", (native, projected) => {
    expect(nativeToolCallName(native)).toBe(projected);
  });

  it("recognises projected names only when projection is on", () => {
    const settings = {
      toolResultTimeoutMs: 1,
      claudeTools: ["Bash"],
      userMcpServers: [],
    };
    expect(projectedNativeName(settings, "claude_bash")).toBe(false);
    expect(
      projectedNativeName(
        { ...settings, nativeToolCalls: "host" },
        "claude_bash",
      ),
    ).toBe(true);
    expect(
      projectedNativeName(
        { ...settings, nativeToolCalls: "host" },
        "claude_read",
      ),
    ).toBe(false);
  });

  it("announces the call, allows on a successful host result and ignores later results", async () => {
    const projected = new ProjectedNativeCalls();
    const announced: HostToolCall[] = [];
    const decision = projected.park(call("t1"), 1000, (c) => announced.push(c));
    expect(announced).toEqual([call("t1")]);
    const result = {
      toolCallId: "t1",
      toolName: "claude_bash",
      content: [{ type: "text" as const, text: "ok" }],
      isError: false,
    };
    expect(projected.deliver(result)).toBe(true);
    expect(await decision).toEqual({ behavior: "allow" });
    expect(projected.deliver({ ...result, isError: true })).toBe(true);
    expect(projected.deliver({ ...result, toolCallId: "other" })).toBe(false);
  });

  it("denies with the host's error text, on timeout and on close", async () => {
    vi.useFakeTimers();
    const projected = new ProjectedNativeCalls();
    const denied = projected.park(call("t2"), 1000, () => {});
    projected.deliver({
      toolCallId: "t2",
      toolName: "claude_bash",
      content: [{ type: "text", text: "blocked by policy" }],
      isError: true,
    });
    expect(await denied).toEqual({
      behavior: "deny",
      message: "blocked by policy",
    });
    const late = projected.park(call("t3"), 50, () => {});
    await vi.advanceTimersByTimeAsync(60);
    expect(await late).toEqual({
      behavior: "deny",
      message: "Host tool result deadline exceeded",
    });
    const closed = projected.park(call("t4"), 1000, () => {});
    projected.closeAll("Host session closed");
    expect(await closed).toEqual({
      behavior: "deny",
      message: "Host session closed",
    });
  });

  it("rejects a result under a different name", () => {
    const projected = new ProjectedNativeCalls();
    void projected.park(call("t5"), 1000, () => {});
    expect(() =>
      projected.deliver({
        toolCallId: "t5",
        toolName: "claude_read",
        content: [],
        isError: false,
      }),
    ).toThrow("Tool result name mismatch");
  });
});

describe("native result waiters", () => {
  const result = (id: string) => ({
    toolCallId: id,
    toolName: "",
    content: [{ type: "text" as const, text: `${id} output` }],
    isError: false,
  });

  it("resolves a waiter with Claude's result for a projected call only", async () => {
    const waiters = new NativeResultWaiters();
    waiters.resolve("unknown", result("unknown"));
    waiters.expect("t1");
    const waiting = waiters.wait("t1");
    waiters.resolve("t1", result("t1"));
    expect(await waiting).toEqual(result("t1"));
    expect(waiters.isProjected("t1")).toBe(false);
  });

  it("keeps an early result, and fails or aborts waits", async () => {
    const waiters = new NativeResultWaiters();
    waiters.expect("t2");
    waiters.resolve("t2", result("t2"));
    expect(await waiters.wait("t2")).toEqual(result("t2"));
    waiters.expect("t3");
    const failed = waiters.wait("t3");
    waiters.fail("t3", "Claude session closed");
    await expect(failed).rejects.toThrow("Claude session closed");
    waiters.expect("t4");
    const controller = new AbortController();
    const aborted = waiters.wait("t4", controller.signal);
    controller.abort();
    await expect(aborted).rejects.toThrow("aborted");
    waiters.resolve("t4", result("t4"));
    expect(waiters.isProjected("t4")).toBe(false);
    waiters.expect("t4");
    const next = waiters.wait("t4");
    waiters.resolve("t4", result("t4-new"));
    expect(await next).toEqual(result("t4-new"));
  });
});
