import { afterEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import type {
  DriverSessionRequest,
  JsonObject,
  UnsequencedClaudeDriverEvent,
} from "../../../src/contracts/index.js";
import { ControlChannel } from "../../../src/drivers/cli/controls.js";
import { createCliDriver } from "../../../src/drivers/cli/index.js";
import { NATIVE_TOOL_GATE_CALLBACK } from "../../../src/drivers/native-tool-gate.js";

const session = (nativeToolGate: boolean): DriverSessionRequest => ({
  identity: {
    sessionId: "host-gate",
    branchId: "main",
    historyRevision: "1",
    driver: "cli",
    cwd: "/sandbox",
    configurationDigest: "gate",
    history: { messages: [], messageDigests: [], digest: "empty" },
  },
  resume: { mode: "fresh", restoration: "none", reason: "offline test" },
  model: "offline-model",
  systemPrompt: "Offline system",
  tools: [
    {
      name: "edit",
      description: "Host edit",
      owner: "host",
      inputSchema: { type: "object" },
    },
  ],
  settings: {
    toolResultTimeoutMs: 50,
    claudeTools: ["Bash", "Read"],
    userMcpServers: [],
    nativeToolGate,
  },
  auth: { mode: "claude-login" },
});

const hookCallback = (
  id: string,
  toolName: string,
  toolInput: Record<string, unknown> = { command: "ls" },
  callbackId = NATIVE_TOOL_GATE_CALLBACK,
) => ({
  type: "control_request",
  request_id: id,
  request: {
    subtype: "hook_callback",
    callback_id: callbackId,
    tool_use_id: `toolu_${id}`,
    input: {
      hook_event_name: "PreToolUse",
      tool_name: toolName,
      tool_input: toolInput,
      tool_use_id: `toolu_${id}`,
    },
  },
});

function channel(nativeToolGate = true) {
  const sent: unknown[] = [];
  const events: UnsequencedClaudeDriverEvent[] = [];
  const failures: string[] = [];
  const controls = new ControlChannel(
    session(nativeToolGate),
    async (packet) => {
      sent.push(packet);
    },
    (event) => events.push(event),
    (message) => failures.push(message),
  );
  return { controls, sent, events, failures };
}

const reply = (id: string, decision: "allow" | "deny", reason?: string) => ({
  type: "control_response",
  response: {
    subtype: "success",
    request_id: id,
    response: {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: decision,
        ...(reason ? { permissionDecisionReason: reason } : {}),
      },
    },
  },
});

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of closers.splice(0)) await close();
});

/** The offline child double echoes the initialize request it received. */
async function initializeRequest(nativeToolGate: boolean) {
  const driver = createCliDriver({
    executable: fileURLToPath(new URL("./offline-claude.mjs", import.meta.url)),
    environment: Object.fromEntries(
      [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
      ].map((name) => [name, undefined]),
    ),
    shutdownTimeoutMs: 60,
    normalizerFactory: () => ({
      normalize: (value) => [
        {
          type: "observation",
          family: "diagnostic",
          subtype: String((value as JsonObject).subtype ?? "frame"),
          data: value as JsonObject,
          attribution: {},
        },
      ],
    }),
  });
  const request = session(nativeToolGate);
  const opened = await driver.openSession({
    ...request,
    identity: { ...request.identity, cwd: process.cwd() },
    settings: { ...request.settings, toolResultTimeoutMs: 1000 },
  });
  closers.push(() => opened.close());
  for await (const event of opened.events)
    if (event.type === "observation" && event.subtype === "initialize-request")
      return (event.data as { request: JsonObject }).request;
  throw new Error("No initialize request observed");
}

describe("CLI native tool gate (PreToolUse hook callback)", () => {
  it("registers the PreToolUse callback only when the gate is on", async () => {
    expect((await initializeRequest(true)).hooks).toEqual({
      PreToolUse: [{ hookCallbackIds: [NATIVE_TOOL_GATE_CALLBACK] }],
    });
    expect((await initializeRequest(false)).hooks).toEqual({});
  });

  it("asks the host before a native call runs and returns its allow as the hook output", async () => {
    const { controls, sent, events } = channel();
    expect(
      controls.handle(hookCallback("h1", "Read", { file_path: "a" })),
    ).toBe(true);
    expect(events).toEqual([
      {
        type: "interaction_request",
        request: {
          kind: "tool-use",
          requestId: "h1",
          toolUseId: "toolu_h1",
          toolName: "Read",
          input: { file_path: "a" },
          owner: "claude",
        },
        attribution: { toolUseId: "toolu_h1" },
      },
    ]);
    expect(sent).toEqual([]);
    await controls.answer({
      kind: "tool-use",
      requestId: "h1",
      decision: { behavior: "allow" },
    });
    expect(sent).toEqual([reply("h1", "allow")]);
  });

  it("returns a host denial with its reason", async () => {
    const { controls, sent } = channel();
    controls.handle(hookCallback("h2", "Bash"));
    await controls.answer({
      kind: "tool-use",
      requestId: "h2",
      decision: { behavior: "deny", message: "Read-only turn" },
    });
    expect(sent).toEqual([reply("h2", "deny", "Read-only turn")]);
  });

  it("denies, never errors, when the host doesn't decide in time", async () => {
    vi.useFakeTimers();
    const { controls, sent, events } = channel();
    controls.handle(hookCallback("h3", "Bash"));
    await vi.advanceTimersByTimeAsync(60);
    expect(events.at(-1)).toEqual({
      type: "interaction_cancel",
      requestId: "h3",
      attribution: {},
    });
    expect(sent).toEqual([
      reply("h3", "deny", "Host interaction deadline exceeded"),
    ]);
  });

  it("denies parked native calls when the session closes", async () => {
    const { controls, sent } = channel();
    controls.handle(hookCallback("h4", "Bash"));
    await controls.close();
    expect(sent).toEqual([reply("h4", "deny", "Host session closed")]);
  });

  it("lets host MCP calls through without asking, since the host runs them itself", () => {
    const { controls, sent, events } = channel();
    controls.handle(hookCallback("h5", "mcp__host__edit", { path: "x" }));
    expect(events).toEqual([]);
    expect(sent).toEqual([reply("h5", "allow")]);
  });

  it("refuses hook callbacks it never registered", () => {
    const off = channel(false);
    off.controls.handle(hookCallback("h6", "Bash"));
    const other = channel(true);
    other.controls.handle(hookCallback("h7", "Bash", {}, "someone-else"));
    for (const [{ sent, events }, id] of [
      [off, "h6"],
      [other, "h7"],
    ] as const) {
      expect(events.some((event) => event.type === "interaction_request")).toBe(
        false,
      );
      expect(sent).toEqual([
        {
          type: "control_response",
          response: {
            subtype: "error",
            request_id: id,
            error: "Unregistered hook callback",
          },
        },
      ]);
    }
  });

  it("rejects a PreToolUse callback without an authoritative tool ID", () => {
    const { controls } = channel();
    const packet = hookCallback("h8", "Bash");
    delete (packet.request as Record<string, unknown>).tool_use_id;
    delete (packet.request.input as Record<string, unknown>).tool_use_id;
    expect(() => controls.handle(packet)).toThrow(
      "PreToolUse requires tool name, authoritative tool ID and input",
    );
  });

  it("marks a subagent's call with its owner and agent id", () => {
    const { controls, events } = channel();
    const packet = hookCallback("h9", "Bash");
    (packet.request.input as Record<string, unknown>).agent_id = "agent-3";
    controls.handle(packet);
    expect(events[0]).toMatchObject({
      type: "interaction_request",
      request: { kind: "tool-use", owner: "subagent", agentId: "agent-3" },
    });
  });
});
