import { describe, expect, it, vi } from "vitest";
import type {
  ClaudeDriver,
  ClaudeDriverEvent,
  ClaudeDriverSession,
  ClaudeRoundEvent,
  DriverEventPayload,
  HostRoundRequest,
  HostToolResult,
  InteractionResponse,
  NativeToolDecision,
  NativeToolPolicy,
} from "../../src/contracts/index.js";
import { createClaudeRuntime } from "../../src/core/runtime.js";

/** Offline session double: the test emits driver events and reads answers. */
class Session implements ClaudeDriverSession {
  private items: ClaudeDriverEvent[] = [];
  private wake: (() => void) | undefined;
  private ended = false;
  private sequence = 0;
  readonly delivered: HostToolResult[] = [];
  readonly answers: InteractionResponse[] = [];
  readonly events: AsyncIterable<ClaudeDriverEvent> = {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        for (;;) {
          const item = this.items.shift();
          if (item) return { done: false, value: item };
          if (this.ended) return { done: true, value: undefined };
          await new Promise<void>((resolve) => (this.wake = resolve));
        }
      },
    }),
  };
  emit(payload: DriverEventPayload): void {
    this.items.push({
      ...payload,
      sequence: ++this.sequence,
      attribution: { claudeSessionId: "claude", parentToolUseId: null },
    } as ClaudeDriverEvent);
    this.wake?.();
  }
  async submitPrompt(): Promise<void> {}
  async deliverToolResults(results: readonly HostToolResult[]): Promise<void> {
    this.delivered.push(...results);
  }
  async answerInteraction(response: InteractionResponse): Promise<void> {
    this.answers.push(response);
  }
  async interrupt(): Promise<void> {}
  async close(): Promise<void> {
    this.ended = true;
    this.wake?.();
  }
}

function driver() {
  const sessions: Session[] = [];
  const value: ClaudeDriver = {
    kind: "cli",
    capabilities: {
      contractVersion: 1,
      driver: "cli",
      toolCorrelation: "claude-tool-use-meta",
      residentSessions: true,
      persistedResume: false,
      structuredToolResults: true,
      images: true,
      steering: "unsupported",
      interactions: ["permission", "tool-use"],
      supportedDialogKinds: [],
      forwardSubagentText: false,
    },
    openSession: async (request) => {
      const session = new Session();
      sessions.push(session);
      session.emit({
        type: "initialized",
        claudeSessionId: "claude",
        model: request.model,
        runtimeVersion: "2.1.332",
        capabilities: [],
        tools: ["Bash", "Read"],
        mcpServers: [],
      });
      return session;
    },
  };
  return { value, sessions };
}

const round: HostRoundRequest = {
  roundId: "r1",
  session: { sessionId: "host", branchId: "root", historyRevision: "0" },
  cwd: "/sandbox",
  model: "model",
  systemPrompt: "system",
  tools: [],
  transcript: [],
  input: { kind: "prompt", content: [{ type: "text", text: "go" }] },
  settings: {
    toolResultTimeoutMs: 5000,
    claudeTools: ["Bash", "Read"],
    userMcpServers: [],
    nativeToolCalls: "host",
  },
  auth: { mode: "claude-login" },
};

const projected = (id: string, native: "Bash" | "Read") => ({
  type: "tool_call" as const,
  id,
  name: native === "Bash" ? "claude_bash" : "claude_read",
  arguments: { path: id },
});

/** Claude proposes these native calls in one assistant message. */
function propose(
  session: Session,
  messageId: string,
  calls: { id: string; native: "Bash" | "Read" }[],
) {
  session.emit({ type: "message_start", messageId });
  calls.forEach(({ id, native }, index) => {
    session.emit({
      type: "content_start",
      messageId,
      index,
      content: projected(id, native),
    });
    session.emit({ type: "content_end", messageId, index });
    session.emit({
      type: "native_tool_use",
      call: { ...projected(id, native), name: native },
      owner: "claude",
    });
  });
  session.emit({ type: "message_end", messageId, stopReason: "tool_use" });
}

/** Claude Code's PreToolUse hook asks the host policy. */
function ask(
  session: Session,
  id: string,
  native: "Bash" | "Read",
  agentId?: string,
) {
  session.emit({
    type: "interaction_request",
    request: {
      kind: "tool-use",
      requestId: `req-${id}`,
      toolUseId: id,
      toolName: native,
      input: { path: id },
      ...(agentId ? { owner: "subagent", agentId } : { owner: "claude" }),
    },
  });
}

/** Claude continues with text and ends its turn. */
function answer(session: Session, messageId: string, text: string) {
  session.emit({ type: "message_start", messageId });
  session.emit({
    type: "content_start",
    messageId,
    index: 0,
    content: { type: "text", text },
  });
  session.emit({ type: "content_end", messageId, index: 0 });
  session.emit({ type: "message_end", messageId, stopReason: "end_turn" });
  session.emit({
    type: "turn_end",
    status: "success",
    subtype: "success",
    isError: false,
  });
}

function controlled() {
  const decide = new Map<string, (decision: NativeToolDecision) => void>();
  const policy: NativeToolPolicy = ({ call }) =>
    new Promise((resolve) => decide.set(call.id, resolve));
  return { policy, decide };
}

async function start(policy: NativeToolPolicy) {
  const { value, sessions } = driver();
  const runtime = createClaudeRuntime({
    driver: value,
    nativeToolPolicy: policy,
  });
  const events: ClaudeRoundEvent[] = [];
  const done = (async () => {
    for await (const event of runtime.streamRound(round)) events.push(event);
  })();
  await vi.waitFor(() => expect(sessions).toHaveLength(1));
  return { runtime, session: sessions[0]!, events, done };
}

describe("visible native calls with a host policy", () => {
  it("drops a denied projected call and ends the round normally with Claude's text", async () => {
    const { runtime, session, events, done } = await start(() => ({
      behavior: "deny",
      message: "No commands",
    }));
    propose(session, "m1", [{ id: "toolu_1", native: "Bash" }]);
    ask(session, "toolu_1", "Bash");
    await vi.waitFor(() => expect(session.answers).toHaveLength(1));
    answer(session, "m2", "I wasn't allowed to run that.");
    await done;
    const end = events.at(-1);
    expect(end).toMatchObject({
      type: "round_end",
      reason: "stop",
      pendingToolCallIds: [],
      content: [{ type: "text", text: "I wasn't allowed to run that." }],
    });
    expect(session.answers[0]).toMatchObject({
      kind: "tool-use",
      decision: { behavior: "deny", message: "No commands" },
    });
    await runtime.closeAll();
  });

  it("waits for every decision in a batch and hands the host only the allowed call", async () => {
    const { policy, decide } = controlled();
    const { runtime, session, events, done } = await start(policy);
    propose(session, "m1", [
      { id: "toolu_a", native: "Read" },
      { id: "toolu_b", native: "Bash" },
    ]);
    ask(session, "toolu_a", "Read");
    ask(session, "toolu_b", "Bash");
    await vi.waitFor(() => expect(decide.size).toBe(2));
    decide.get("toolu_a")!({ behavior: "allow" });
    await vi.waitFor(() => expect(session.answers).toHaveLength(1));
    // The allowed call parks while the other decision is still pending.
    session.emit({
      type: "host_tool_request",
      call: projected("toolu_a", "Read"),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events.some((event) => event.type === "round_end")).toBe(false);
    decide.get("toolu_b")!({ behavior: "deny", message: "No commands" });
    await done;
    expect(events.at(-1)).toMatchObject({
      type: "round_end",
      reason: "toolUse",
      pendingToolCallIds: ["toolu_a"],
      content: [projected("toolu_a", "Read")],
    });
    await runtime.closeAll();
  });

  it("treats a policy the driver stopped waiting for as a denial and drops the call", async () => {
    const { policy } = controlled();
    const { runtime, session, events, done } = await start(policy);
    propose(session, "m1", [{ id: "toolu_t", native: "Bash" }]);
    ask(session, "toolu_t", "Bash");
    await new Promise((resolve) => setTimeout(resolve, 10));
    session.emit({ type: "interaction_cancel", requestId: "req-toolu_t" });
    answer(session, "m2", "Timed out.");
    await done;
    expect(events.at(-1)).toMatchObject({
      type: "round_end",
      reason: "stop",
      content: [{ type: "text", text: "Timed out." }],
    });
    expect(session.answers).toEqual([]);
    await runtime.closeAll();
  });

  it("drops the call when the policy throws", async () => {
    const { runtime, session, events, done } = await start(() => {
      throw new Error("policy down");
    });
    propose(session, "m1", [{ id: "toolu_x", native: "Bash" }]);
    ask(session, "toolu_x", "Bash");
    await vi.waitFor(() => expect(session.answers).toHaveLength(1));
    answer(session, "m2", "Denied.");
    await done;
    expect(events.at(-1)).toMatchObject({ type: "round_end", reason: "stop" });
    await runtime.closeAll();
  });

  it("leaves a subagent's unprojected call alone", async () => {
    const decisions: string[] = [];
    const { runtime, session, events, done } = await start(({ owner }) => {
      decisions.push(owner);
      return { behavior: "deny", message: "No subagent commands" };
    });
    ask(session, "toolu_s", "Bash", "agent-1");
    await vi.waitFor(() => expect(session.answers).toHaveLength(1));
    answer(session, "m1", "Done.");
    await done;
    expect(decisions).toEqual(["subagent"]);
    expect(events.at(-1)).toMatchObject({
      type: "round_end",
      reason: "stop",
      content: [{ type: "text", text: "Done." }],
    });
    await runtime.closeAll();
  });

  it("settles a call the policy denies after the host already received it", async () => {
    const { policy, decide } = controlled();
    const { runtime, session, events, done } = await start(policy);
    // Claude holds the second call behind the first: only the first hook arrives.
    propose(session, "m1", [
      { id: "toolu_1", native: "Read" },
      { id: "toolu_2", native: "Bash" },
    ]);
    ask(session, "toolu_1", "Read");
    await vi.waitFor(() => expect(decide.size).toBe(1));
    decide.get("toolu_1")!({ behavior: "allow" });
    session.emit({
      type: "host_tool_request",
      call: projected("toolu_1", "Read"),
    });
    await done;
    expect(events.at(-1)).toMatchObject({
      type: "round_end",
      reason: "toolUse",
    });
    const results = ["toolu_1", "toolu_2"].map((id, index) => ({
      toolCallId: id,
      toolName: index === 0 ? "claude_read" : "claude_bash",
      content: [{ type: "text" as const, text: `${id} ok` }],
      isError: false,
    }));
    const second: ClaudeRoundEvent[] = [];
    const next = (async () => {
      for await (const event of runtime.streamRound({
        ...round,
        roundId: "r2",
        transcript: [
          { role: "user", content: [{ type: "text", text: "go" }] },
          {
            role: "assistant",
            content: [
              projected("toolu_1", "Read"),
              projected("toolu_2", "Bash"),
            ],
            stopReason: "toolUse",
          },
          ...results.map((result) => ({
            role: "tool_result" as const,
            ...result,
          })),
        ],
        input: { kind: "tool-results", results },
      }))
        second.push(event);
    })();
    await vi.waitFor(() => expect(session.delivered.length).toBeGreaterThan(0));
    // Now the held call's hook arrives and the policy denies it.
    ask(session, "toolu_2", "Bash");
    await vi.waitFor(() => expect(decide.size).toBe(2));
    decide.get("toolu_2")!({ behavior: "deny", message: "No commands" });
    await vi.waitFor(() => expect(session.answers).toHaveLength(2));
    answer(session, "m2", "Read worked; the command was refused.");
    await next;
    expect(second.at(-1)).toMatchObject({
      type: "round_end",
      reason: "stop",
      content: [
        { type: "text", text: "Read worked; the command was refused." },
      ],
    });
    await runtime.closeAll();
    void events;
  });
});
