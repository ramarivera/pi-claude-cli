import { afterEach, describe, expect, it } from "vitest";
import type {
  HookCallback,
  Options,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  ClaudeDriverEvent,
  ClaudeDriverSession,
  DriverSessionRequest,
  UnsequencedClaudeDriverEvent,
} from "../../../src/contracts/index.js";
import {
  createSdkDriver,
  type SdkQueryFactory,
} from "../../../src/drivers/sdk/index.js";
import { AsyncQueue } from "../../../src/drivers/sdk/queue.js";

const sessions: ClaudeDriverSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
});

const request = (nativeToolGate?: boolean): DriverSessionRequest => ({
  identity: {
    sessionId: "host-gate",
    branchId: "branch",
    historyRevision: "r1",
    driver: "sdk",
    cwd: "/tmp/sandbox",
    configurationDigest: "config",
    history: { messages: [], messageDigests: [], digest: "empty" },
  },
  resume: { mode: "fresh", restoration: "none", reason: "offline test" },
  model: "claude-haiku-4-5",
  systemPrompt: "offline system",
  tools: [
    {
      owner: "host",
      name: "edit",
      description: "Host edit",
      inputSchema: { type: "object" },
    },
  ],
  settings: {
    toolResultTimeoutMs: 1000,
    claudeTools: ["Bash", "Read"],
    userMcpServers: [],
    ...(nativeToolGate === undefined ? {} : { nativeToolGate }),
  },
  auth: { mode: "claude-login" },
});

async function open(r: DriverSessionRequest) {
  const output = new AsyncQueue<unknown>();
  let options: Options | undefined;
  const query: SdkQueryFactory = (params) => {
    options = params.options;
    void (async () => {
      for await (const _prompt of params.prompt as AsyncIterable<SDKUserMessage>);
    })();
    return {
      [Symbol.asyncIterator]: () => output[Symbol.asyncIterator](),
      interrupt: async () => undefined,
      close: () => output.end(),
    };
  };
  const session = await createSdkDriver({
    query,
    environment: {
      ANTHROPIC_API_KEY: undefined,
      ANTHROPIC_AUTH_TOKEN: undefined,
      ANTHROPIC_BASE_URL: undefined,
      CLAUDE_CODE_OAUTH_TOKEN: undefined,
      CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: undefined,
      CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: undefined,
      CLAUDE_CODE_API_KEY_HELPER: undefined,
      CLAUDE_CODE_USE_BEDROCK: undefined,
      CLAUDE_CODE_USE_VERTEX: undefined,
      CLAUDE_CONFIG_DIR: "/tmp/offline-login-selection",
    },
    executable: "/tmp/official-claude",
    normalizerFactory: () => ({
      normalize: (message) => [message as UnsequencedClaudeDriverEvent],
    }),
    shutdownTimeoutMs: 30,
  }).openSession(r);
  sessions.push(session);
  await session.submitPrompt({
    turnId: "t1",
    content: [{ type: "text", text: "go" }],
  });
  if (!options) throw new Error("SDK query was not started");
  return { session, options, events: session.events[Symbol.asyncIterator]() };
}

function preToolUse(options: Options): HookCallback {
  const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
  if (!hook) throw new Error("Missing PreToolUse hook");
  return hook;
}

const input = (toolName: string, id: string) => ({
  hook_event_name: "PreToolUse" as const,
  session_id: "s",
  transcript_path: "/tmp/t",
  cwd: "/tmp/sandbox",
  tool_name: toolName,
  tool_input: { command: "ls" },
  tool_use_id: id,
});

async function nextInteraction(events: AsyncIterator<ClaudeDriverEvent>) {
  for (;;) {
    const next = await events.next();
    if (next.done) throw new Error("events ended");
    if (next.value.type === "interaction_request") return next.value.request;
  }
}

describe("SDK native tool gate (PreToolUse hook)", () => {
  it("registers no hook unless the gate is on", async () => {
    expect((await open(request())).options.hooks).toBeUndefined();
    expect((await open(request(false))).options.hooks).toBeUndefined();
  });

  it("parks every native call for the host and returns its decision as hook output", async () => {
    const { session, options, events } = await open(request(true));
    const signal = new AbortController().signal;
    const allowed = preToolUse(options)(input("Read", "toolu_1"), "toolu_1", {
      signal,
    });
    expect(await nextInteraction(events)).toEqual({
      kind: "tool-use",
      requestId: "pretooluse-toolu_1",
      toolUseId: "toolu_1",
      toolName: "Read",
      input: { command: "ls" },
      owner: "claude",
    });
    await session.answerInteraction({
      kind: "tool-use",
      requestId: "pretooluse-toolu_1",
      decision: { behavior: "allow" },
    });
    expect(await allowed).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
      },
    });

    const denied = preToolUse(options)(input("Bash", "toolu_2"), "toolu_2", {
      signal,
    });
    await nextInteraction(events);
    await session.answerInteraction({
      kind: "tool-use",
      requestId: "pretooluse-toolu_2",
      decision: { behavior: "deny", message: "Read-only turn" },
    });
    expect(await denied).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "Read-only turn",
      },
    });
  });

  it("denies when Claude cancels the hook before the host decides", async () => {
    const { options, events } = await open(request(true));
    const controller = new AbortController();
    const pending = preToolUse(options)(input("Bash", "toolu_3"), "toolu_3", {
      signal: controller.signal,
    });
    await nextInteraction(events);
    controller.abort();
    expect(await pending).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
  });

  it("lets host MCP calls through without asking", async () => {
    const { options } = await open(request(true));
    expect(
      await preToolUse(options)(
        input("mcp__host__edit", "toolu_4"),
        "toolu_4",
        { signal: new AbortController().signal },
      ),
    ).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
      },
    });
  });

  it("marks a subagent's call with its owner and agent id", async () => {
    const { options, events } = await open(request(true));
    void preToolUse(options)(
      {
        ...input("Bash", "toolu_5"),
        agent_id: "agent-9",
      } as Parameters<HookCallback>[0],
      "toolu_5",
      { signal: new AbortController().signal },
    );
    expect(await nextInteraction(events)).toMatchObject({
      kind: "tool-use",
      toolUseId: "toolu_5",
      owner: "subagent",
      agentId: "agent-9",
    });
  });
});
