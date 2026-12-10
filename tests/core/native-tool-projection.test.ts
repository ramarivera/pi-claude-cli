import { describe, expect, it, vi } from "vitest";
import type {
  ClaudeDriver,
  ClaudeDriverEvent,
  ClaudeDriverSession,
  ClaudeRoundEvent,
  DriverEventPayload,
  DriverSessionRequest,
  HostRoundRequest,
  HostToolResult,
  InteractionResponse,
} from "../../src/contracts/index.js";
import { createClaudeEventNormalizer } from "../../src/core/index.js";
import { createClaudeRuntime } from "../../src/core/runtime.js";

describe("normalizer projection of native tool use", () => {
  const normalizer = (nativeToolCalls?: "host") =>
    createClaudeEventNormalizer({
      tools: [],
      hostMcpServerName: "host",
      requestedModel: "model",
      ...(nativeToolCalls ? { nativeToolCalls } : {}),
    });
  const frame = (parent: string | null) => ({
    type: "assistant",
    session_id: "s",
    parent_tool_use_id: parent,
    uuid: `snap-${parent}`,
    message: {
      id: "m1",
      model: "model",
      content: [
        { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } },
      ],
      stop_reason: "tool_use",
    },
  });

  it("projects a main-context native call as host tool_call content", () => {
    const events = normalizer("host").normalize(frame(null));
    expect(events.find((e) => e.type === "assistant_snapshot")).toMatchObject({
      content: [
        {
          type: "tool_call",
          id: "t1",
          name: "claude_bash",
          arguments: { command: "ls" },
        },
      ],
    });
    expect(events.find((e) => e.type === "native_tool_use")).toMatchObject({
      call: { id: "t1", name: "Bash" },
    });
  });

  it("leaves subagent calls and the default unprojected", () => {
    for (const events of [
      normalizer("host").normalize(frame("parent")),
      normalizer().normalize(frame(null)),
    ])
      expect(events.some((e) => e.type === "assistant_snapshot")).toBe(false);
  });
});

class Session implements ClaudeDriverSession {
  private items: ClaudeDriverEvent[] = [];
  private wake: (() => void) | undefined;
  private ended = false;
  private sequence = 0;
  readonly delivered: HostToolResult[] = [];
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
  async answerInteraction(_response: InteractionResponse): Promise<void> {}
  async interrupt(): Promise<void> {}
  async close(): Promise<void> {
    this.ended = true;
    this.wake?.();
  }
}

const driver = () => {
  const sessions: Session[] = [];
  const opened: DriverSessionRequest[] = [];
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
      opened.push(request);
      const session = new Session();
      sessions.push(session);
      session.emit({
        type: "initialized",
        claudeSessionId: "claude",
        model: request.model,
        runtimeVersion: "2.1.332",
        capabilities: [],
        tools: ["Bash"],
        mcpServers: [],
      });
      return session;
    },
  };
  return { value, sessions, opened };
};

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
    claudeTools: ["Bash"],
    userMcpServers: [],
    nativeToolCalls: "host",
  },
  auth: { mode: "claude-login" },
};

const projectedCall = {
  type: "tool_call" as const,
  id: "toolu_1",
  name: "claude_bash",
  arguments: { command: "echo hi" },
};

describe("runtime projection of native calls", () => {
  it("ends the round with the projected call and releases it with Claude's own result", async () => {
    const { value, sessions } = driver();
    const runtime = createClaudeRuntime({ driver: value });
    const events: ClaudeRoundEvent[] = [];
    const done = (async () => {
      for await (const event of runtime.streamRound(round)) events.push(event);
    })();
    await vi.waitFor(() => expect(sessions).toHaveLength(1));
    const session = sessions[0]!;
    session.emit({ type: "message_start", messageId: "m1" });
    session.emit({
      type: "content_start",
      messageId: "m1",
      index: 0,
      content: projectedCall,
    });
    session.emit({ type: "content_end", messageId: "m1", index: 0 });
    session.emit({
      type: "native_tool_use",
      call: { ...projectedCall, name: "Bash" },
      owner: "claude",
    });
    session.emit({
      type: "message_end",
      messageId: "m1",
      stopReason: "tool_use",
    });
    session.emit({ type: "host_tool_request", call: projectedCall });
    await done;
    expect(events.at(-1)).toMatchObject({
      type: "round_end",
      reason: "toolUse",
      pendingToolCallIds: ["toolu_1"],
      content: [projectedCall],
    });

    const released = runtime.releaseNativeToolCall!("toolu_1");
    await vi.waitFor(() => expect(session.delivered).toHaveLength(1));
    expect(session.delivered[0]).toMatchObject({
      toolCallId: "toolu_1",
      toolName: "claude_bash",
      isError: false,
    });
    session.emit({
      type: "native_tool_result",
      toolUseId: "toolu_1",
      content: [{ type: "text", text: "hi" }],
      isError: false,
    });
    expect(await released).toEqual({
      toolCallId: "toolu_1",
      toolName: "claude_bash",
      content: [{ type: "text", text: "hi" }],
      isError: false,
    });
    await runtime.closeAll();
  });

  it("refuses to release a call that isn't a parked projected native call", async () => {
    const runtime = createClaudeRuntime({ driver: driver().value });
    await expect(runtime.releaseNativeToolCall!("missing")).rejects.toThrow(
      "No projected native call missing is waiting",
    );
  });
});
