import { describe, expect, it, vi } from "vitest";
import type {
  ClaudeDriver,
  ClaudeDriverEvent,
  ClaudeDriverSession,
  DriverEventPayload,
  DriverSessionRequest,
  HostRoundRequest,
  InteractionResponse,
} from "../../src/contracts/index.js";
import { createClaudeRuntime } from "../../src/core/runtime.js";

class Session implements ClaudeDriverSession {
  private items: ClaudeDriverEvent[] = [];
  private wake: (() => void) | undefined;
  private ended = false;
  private sequence = 0;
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
      attribution: { claudeSessionId: "claude" },
    } as ClaudeDriverEvent);
    this.wake?.();
  }
  async submitPrompt(): Promise<void> {}
  async deliverToolResults(): Promise<void> {}
  async answerInteraction(response: InteractionResponse): Promise<void> {
    this.answers.push(response);
  }
  async interrupt(): Promise<void> {}
  async close(): Promise<void> {
    this.ended = true;
    this.wake?.();
  }
}

const driver = () => {
  const opened: DriverSessionRequest[] = [];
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
      interactions: ["permission"],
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
        tools: [],
        mcpServers: [],
      });
      return session;
    },
  };
  return { value, opened, sessions };
};

const round: HostRoundRequest = {
  roundId: "r1",
  session: { sessionId: "host", branchId: "root", historyRevision: "0" },
  cwd: "/sandbox",
  model: "model",
  systemPrompt: "system",
  tools: [],
  transcript: [],
  input: { kind: "prompt", content: [{ type: "text", text: "look" }] },
  settings: {
    toolResultTimeoutMs: 1000,
    claudeTools: ["Read", "Bash", "Edit"],
    userMcpServers: [
      {
        name: "remote",
        config: { type: "http", url: "https://example.invalid" },
      },
    ],
    toolMode: "read-only",
  },
  auth: { mode: "claude-login" },
};

describe("read-only turns in the runtime", () => {
  it("opens the session with only read tools and denies anything else Claude asks for", async () => {
    const { value, opened, sessions } = driver();
    const runtime = createClaudeRuntime({ driver: value });
    const done = (async () => {
      for await (const _event of runtime.streamRound(round));
    })();
    await vi.waitFor(() => expect(sessions).toHaveLength(1));
    expect(opened[0]?.settings).toMatchObject({
      toolMode: "read-only",
      claudeTools: ["Read"],
      userMcpServers: [],
    });
    const session = sessions[0]!;
    for (const toolName of ["Read", "Bash", "mcp__remote__write"])
      session.emit({
        type: "interaction_request",
        request: {
          kind: "permission",
          requestId: toolName,
          toolUseId: `id-${toolName}`,
          toolName,
          input: { path: "x" },
        },
      });
    await vi.waitFor(() => expect(session.answers).toHaveLength(3));
    expect(
      session.answers.map((answer) =>
        answer.kind === "permission" ? answer.decision.behavior : answer.kind,
      ),
    ).toEqual(["allow", "deny", "deny"]);
    session.emit({
      type: "turn_end",
      status: "success",
      subtype: "success",
      isError: false,
    });
    await done;
    await runtime.closeAll();
  });
});
