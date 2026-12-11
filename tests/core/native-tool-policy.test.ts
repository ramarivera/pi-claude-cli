import { describe, expect, it, vi } from "vitest";
import type {
  ClaudeDriver,
  ClaudeDriverEvent,
  ClaudeDriverSession,
  ClaudeRoundEvent,
  DriverEventPayload,
  DriverSessionRequest,
  HostRoundRequest,
  InteractionResponse,
  NativeToolDecisionRequest,
  NativeToolPolicy,
} from "../../src/contracts/index.js";
import { createClaudeRuntime } from "../../src/core/runtime.js";

/** Offline session double: the test emits driver events and reads the answers. */
class GateSession implements ClaudeDriverSession {
  private items: ClaudeDriverEvent[] = [];
  private wake: (() => void) | undefined;
  private ended = false;
  private sequence = 0;
  readonly answers: InteractionResponse[] = [];
  /** Like both drivers: an answer for a cancelled interaction is refused. */
  readonly cancelled = new Set<string>();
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
    if (this.cancelled.has(response.requestId))
      throw new Error("Unknown, answered or canceled interaction request ID");
    this.answers.push(response);
  }
  async interrupt(): Promise<void> {}
  async close(): Promise<void> {
    this.ended = true;
    this.wake?.();
  }
}

class GateDriver implements ClaudeDriver {
  readonly kind = "sdk";
  readonly capabilities = {
    contractVersion: 1 as const,
    driver: "sdk" as const,
    toolCorrelation: "claude-tool-use-meta" as const,
    residentSessions: true,
    persistedResume: false,
    structuredToolResults: true,
    images: true,
    steering: "unsupported" as const,
    interactions: ["permission", "tool-use"] as const,
    supportedDialogKinds: [],
    forwardSubagentText: false,
  };
  readonly opened: DriverSessionRequest[] = [];
  readonly sessions: GateSession[] = [];
  async openSession(request: DriverSessionRequest): Promise<GateSession> {
    this.opened.push(request);
    const session = new GateSession();
    this.sessions.push(session);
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
  }
}

const round = (): HostRoundRequest => ({
  roundId: "r1",
  session: { sessionId: "host", branchId: "root", historyRevision: "0" },
  cwd: "/sandbox",
  model: "model",
  systemPrompt: "system",
  tools: [],
  transcript: [],
  input: { kind: "prompt", content: [{ type: "text", text: "go" }] },
  settings: {
    toolResultTimeoutMs: 1000,
    claudeTools: ["Bash", "Read"],
    userMcpServers: [],
  },
  auth: { mode: "api-key", apiKey: "secret-key" },
});

const toolUse = (
  id: string,
  toolName = "Bash",
  agentId?: string,
): DriverEventPayload => ({
  type: "interaction_request",
  request: {
    kind: "tool-use",
    requestId: `req-${id}`,
    toolUseId: id,
    toolName,
    input: { command: "ls" },
    ...(agentId ? { owner: "subagent", agentId } : { owner: "claude" }),
  },
});

async function run(
  policy?: NativeToolPolicy,
  settings: Partial<HostRoundRequest["settings"]> = {},
) {
  const driver = new GateDriver();
  const runtime = createClaudeRuntime({
    driver,
    ...(policy ? { nativeToolPolicy: policy } : {}),
  });
  const events: ClaudeRoundEvent[] = [];
  const done = (async () => {
    for await (const event of runtime.streamRound({
      ...round(),
      settings: { ...round().settings, ...settings },
    }))
      events.push(event);
  })();
  await vi.waitFor(() => expect(driver.sessions).toHaveLength(1));
  const session = driver.sessions[0]!;
  const finish = async () => {
    session.emit({
      type: "turn_end",
      status: "success",
      subtype: "success",
      isError: false,
    });
    await done;
    await runtime.closeAll();
  };
  return { driver, session, finish, events, runtime, done };
}

describe("host native tool policy", () => {
  it("ignores a gate flag a host sets without a policy", async () => {
    const { driver, finish } = await run(undefined, { nativeToolGate: true });
    expect(driver.opened[0]?.settings).not.toHaveProperty("nativeToolGate");
    await finish();
  });

  it("turns the driver gate on only when the host supplies a policy", async () => {
    const without = await run();
    expect(without.driver.opened[0]?.settings.nativeToolGate).toBeUndefined();
    await without.finish();
    const withPolicy = await run(() => ({ behavior: "allow" }));
    expect(withPolicy.driver.opened[0]?.settings.nativeToolGate).toBe(true);
    await withPolicy.finish();
  });

  it("asks the policy for each native call with the round's context and no credentials", async () => {
    const seen: NativeToolDecisionRequest[] = [];
    const { session, finish } = await run(async (request) => {
      seen.push(request);
      return request.call.name === "Read"
        ? { behavior: "allow" }
        : { behavior: "deny", message: "Writes are off" };
    });
    session.emit(toolUse("toolu_1", "Read"));
    session.emit(toolUse("toolu_2", "Bash"));
    await vi.waitFor(() => expect(session.answers).toHaveLength(2));
    expect(session.answers).toEqual([
      {
        kind: "tool-use",
        requestId: "req-toolu_1",
        decision: { behavior: "allow" },
      },
      {
        kind: "tool-use",
        requestId: "req-toolu_2",
        decision: { behavior: "deny", message: "Writes are off" },
      },
    ]);
    expect(seen[0]?.call).toEqual({
      id: "toolu_1",
      name: "Read",
      input: { command: "ls" },
    });
    expect(seen[0]?.round).toMatchObject({
      roundId: "r1",
      cwd: "/sandbox",
      model: "model",
      settings: { claudeTools: ["Bash", "Read"] },
    });
    expect(seen[0]?.round).not.toHaveProperty("auth");
    expect(JSON.stringify(seen)).not.toContain("secret-key");
    await finish();
  });

  it("denies when the policy throws or returns no decision", async () => {
    const answers = [
      () => {
        throw new Error("policy down");
      },
      () => undefined as never,
    ];
    let call = 0;
    const { session, finish } = await run(() => answers[call++]!());
    session.emit(toolUse("toolu_3"));
    session.emit(toolUse("toolu_4"));
    await vi.waitFor(() => expect(session.answers).toHaveLength(2));
    expect(session.answers.map((answer) => answer.kind)).toEqual([
      "tool-use",
      "tool-use",
    ]);
    expect(
      session.answers.map((answer) =>
        answer.kind === "tool-use" ? answer.decision : undefined,
      ),
    ).toEqual([
      { behavior: "deny", message: "The host tool policy failed" },
      {
        behavior: "deny",
        message: "The host tool policy returned no decision",
      },
    ]);
    await finish();
  });

  it("keeps the existing auto-allow for ordinary permission prompts", async () => {
    const { session, finish } = await run(() => ({
      behavior: "deny",
      message: "unused",
    }));
    session.emit({
      type: "interaction_request",
      request: {
        kind: "permission",
        requestId: "perm-1",
        toolUseId: "toolu_5",
        toolName: "Bash",
        input: { command: "ls" },
      },
    });
    await vi.waitFor(() => expect(session.answers).toHaveLength(1));
    expect(session.answers[0]).toMatchObject({
      kind: "permission",
      decision: { behavior: "allow" },
    });
    await finish();
  });

  it("drops a late decision after the driver cancelled the call, without failing the round", async () => {
    let approve: ((value: { behavior: "allow" }) => void) | undefined;
    let aborted: AbortSignal | undefined;
    const { session, finish, events } = await run(
      (_request, signal) =>
        new Promise((resolve) => {
          aborted = signal;
          approve = resolve;
        }),
    );
    session.emit(toolUse("toolu_6"));
    await vi.waitFor(() => expect(approve).toBeDefined());
    session.cancelled.add("req-toolu_6");
    session.emit({ type: "interaction_cancel", requestId: "req-toolu_6" });
    await vi.waitFor(() => expect(aborted?.aborted).toBe(true));
    approve?.({ behavior: "allow" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(session.answers).toEqual([]);
    await finish();
    expect(events.find((event) => event.type === "round_end")).toMatchObject({
      reason: "stop",
    });
  });

  it("doesn't let a policy that never answers block closing the session", async () => {
    let aborted: AbortSignal | undefined;
    const { session, runtime, done } = await run((_request, signal) => {
      aborted = signal;
      return new Promise<never>(() => {});
    });
    session.emit(toolUse("toolu_7"));
    await vi.waitFor(() => expect(aborted).toBeDefined());
    await runtime.closeAll();
    await done.catch(() => {});
    expect(aborted?.aborted).toBe(true);
  });

  it("shows the policy MCP server names but never their headers or environment values", async () => {
    const seen: NativeToolDecisionRequest[] = [];
    const { session, finish } = await run(
      (request) => {
        seen.push(request);
        return { behavior: "allow" };
      },
      {
        userMcpServers: [
          {
            name: "remote",
            config: {
              type: "http",
              url: "https://example.invalid/mcp",
              headers: { Authorization: "Bearer mcp-secret" },
            },
          },
          {
            name: "local",
            config: {
              type: "stdio",
              command: "server",
              env: { TOKEN: "env-secret" },
            },
          },
        ],
      },
    );
    session.emit(toolUse("toolu_8"));
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]?.round.settings.userMcpServers).toEqual([
      {
        name: "remote",
        config: {
          type: "http",
          url: "https://example.invalid/mcp",
          headers: { Authorization: "[redacted]" },
        },
      },
      {
        name: "local",
        config: {
          type: "stdio",
          command: "server",
          env: { TOKEN: "[redacted]" },
        },
      },
    ]);
    expect(JSON.stringify(seen)).not.toContain("secret");
    await finish();
  });

  it("tells the policy whether the main conversation or a subagent made the call", async () => {
    const seen: NativeToolDecisionRequest[] = [];
    const { session, finish } = await run((request) => {
      seen.push(request);
      return request.owner === "subagent"
        ? { behavior: "deny", message: "Subagents can't run commands" }
        : { behavior: "allow" };
    });
    session.emit(toolUse("toolu_main"));
    session.emit(toolUse("toolu_sub", "Bash", "agent-7"));
    await vi.waitFor(() => expect(session.answers).toHaveLength(2));
    expect(seen.map(({ owner, agentId }) => ({ owner, agentId }))).toEqual([
      { owner: "claude", agentId: undefined },
      { owner: "subagent", agentId: "agent-7" },
    ]);
    expect(
      session.answers.map((answer) =>
        answer.kind === "tool-use" ? answer.decision.behavior : answer.kind,
      ),
    ).toEqual(["allow", "deny"]);
    await finish();
  });
});
