import { describe, expect, it } from "vitest";
import type {
  DriverSessionRequest,
  HostToolCall,
  UnsequencedClaudeDriverEvent,
} from "../../src/contracts/index.js";
import { ControlChannel } from "../../src/drivers/cli/controls.js";
import { ProjectedNativeCalls } from "../../src/drivers/native-tool-calls.js";
import { NATIVE_TOOL_GATE_CALLBACK } from "../../src/drivers/native-tool-gate.js";
import { nativeToolHook } from "../../src/drivers/sdk/native-tool-hook.js";

const request = (): DriverSessionRequest => ({
  identity: {
    sessionId: "host",
    branchId: "main",
    historyRevision: "1",
    driver: "cli",
    cwd: "/sandbox",
    configurationDigest: "projection",
    history: { messages: [], messageDigests: [], digest: "empty" },
  },
  resume: { mode: "fresh", restoration: "none", reason: "offline test" },
  model: "model",
  systemPrompt: "system",
  tools: [],
  settings: {
    toolResultTimeoutMs: 1000,
    claudeTools: ["Bash"],
    userMcpServers: [],
    nativeToolCalls: "host",
  },
  auth: { mode: "claude-login" },
});

const hookInput = (agent?: string) => ({
  hook_event_name: "PreToolUse" as const,
  session_id: "s",
  transcript_path: "/t",
  cwd: "/sandbox",
  tool_name: "Bash",
  tool_input: { command: "ls" },
  tool_use_id: "toolu_1",
  ...(agent ? { agent_id: agent } : {}),
});

const allow = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "allow",
  },
};

describe("CLI PreToolUse under projection", () => {
  it("hands main-context calls to the projector and answers with its decision", async () => {
    const sent: unknown[] = [];
    const events: UnsequencedClaudeDriverEvent[] = [];
    const controls = new ControlChannel(
      request(),
      async (packet) => {
        sent.push(packet);
      },
      (event) => events.push(event),
      () => {},
    );
    const projected: HostToolCall[] = [];
    controls.projectNativeCall = async (call) => {
      projected.push(call);
      return { behavior: "allow" };
    };
    controls.handle({
      type: "control_request",
      request_id: "h1",
      request: {
        subtype: "hook_callback",
        callback_id: NATIVE_TOOL_GATE_CALLBACK,
        tool_use_id: "toolu_1",
        input: hookInput(),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(projected).toEqual([
      {
        type: "tool_call",
        id: "toolu_1",
        name: "claude_bash",
        arguments: { command: "ls" },
      },
    ]);
    expect(sent).toEqual([
      {
        type: "control_response",
        response: { subtype: "success", request_id: "h1", response: allow },
      },
    ]);
    expect(events).toEqual([]);
  });

  it("allows a subagent call without projecting it when no gate is on", async () => {
    const sent: unknown[] = [];
    const controls = new ControlChannel(
      request(),
      async (packet) => {
        sent.push(packet);
      },
      () => {},
      () => {},
    );
    let projected = false;
    controls.projectNativeCall = async () => {
      projected = true;
      return { behavior: "allow" };
    };
    controls.handle({
      type: "control_request",
      request_id: "h2",
      request: {
        subtype: "hook_callback",
        callback_id: NATIVE_TOOL_GATE_CALLBACK,
        tool_use_id: "toolu_2",
        input: hookInput("agent-1"),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(projected).toBe(false);
    expect(sent).toHaveLength(1);
  });
});

describe("SDK PreToolUse under projection", () => {
  it("parks the call as a projected host call and answers with the host's result", async () => {
    const projected = new ProjectedNativeCalls();
    const announced: HostToolCall[] = [];
    const pending = nativeToolHook(
      {
        request: request(),
        projected,
        emit: (call) => announced.push(call),
        park: async () => ({}),
      },
      hookInput(),
      "toolu_1",
      new AbortController().signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(announced).toEqual([
      {
        type: "tool_call",
        id: "toolu_1",
        name: "claude_bash",
        arguments: { command: "ls" },
      },
    ]);
    projected.deliver({
      toolCallId: "toolu_1",
      toolName: "claude_bash",
      content: [{ type: "text", text: "vetoed" }],
      isError: true,
    });
    expect(await pending).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "vetoed",
      },
    });
  });
});

describe("projection eligibility and host policy", () => {
  const gated = (): DriverSessionRequest => {
    const r = request();
    return { ...r, settings: { ...r.settings, nativeToolGate: true } };
  };

  it("CLI: asks the policy first and projects only an allowed call", async () => {
    const sent: { response?: { response?: unknown } }[] = [];
    const events: UnsequencedClaudeDriverEvent[] = [];
    const controls = new ControlChannel(
      gated(),
      async (packet) => {
        sent.push(packet as { response?: { response?: unknown } });
      },
      (event) => events.push(event),
      () => {},
    );
    const projected: HostToolCall[] = [];
    controls.projectNativeCall = async (call) => {
      projected.push(call);
      return { behavior: "allow" };
    };
    for (const id of ["p1", "p2"])
      controls.handle({
        type: "control_request",
        request_id: id,
        request: {
          subtype: "hook_callback",
          callback_id: NATIVE_TOOL_GATE_CALLBACK,
          tool_use_id: `toolu_${id}`,
          input: { ...hookInput(), tool_use_id: `toolu_${id}` },
        },
      });
    expect(events.map((e) => e.type)).toEqual([
      "interaction_request",
      "interaction_request",
    ]);
    expect(projected).toEqual([]);
    await controls.answer({
      kind: "tool-use",
      requestId: "p1",
      decision: { behavior: "deny", message: "policy says no" },
    });
    await controls.answer({
      kind: "tool-use",
      requestId: "p2",
      decision: { behavior: "allow" },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(projected.map((call) => call.id)).toEqual(["toolu_p2"]);
    expect(sent.map((packet) => packet.response?.response)).toEqual([
      {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "policy says no",
        },
      },
      allow,
    ]);
  });

  it("CLI: leaves tools outside the enabled native list unprojected", async () => {
    const sent: unknown[] = [];
    const controls = new ControlChannel(
      request(),
      async (packet) => {
        sent.push(packet);
      },
      () => {},
      () => {},
    );
    let projected = false;
    controls.projectNativeCall = async () => {
      projected = true;
      return { behavior: "allow" };
    };
    controls.handle({
      type: "control_request",
      request_id: "u1",
      request: {
        subtype: "hook_callback",
        callback_id: NATIVE_TOOL_GATE_CALLBACK,
        tool_use_id: "toolu_u1",
        input: {
          ...hookInput(),
          tool_name: "mcp__catalog__lookup",
          tool_use_id: "toolu_u1",
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(projected).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it("SDK: a policy denial stops the call before it is projected", async () => {
    const projected = new ProjectedNativeCalls();
    const announced: HostToolCall[] = [];
    const deny = {
      hookSpecificOutput: {
        hookEventName: "PreToolUse" as const,
        permissionDecision: "deny" as const,
        permissionDecisionReason: "policy says no",
      },
    };
    expect(
      await nativeToolHook(
        {
          request: gated(),
          projected,
          emit: (call) => announced.push(call),
          park: async () => deny,
        },
        hookInput(),
        "toolu_1",
        new AbortController().signal,
      ),
    ).toEqual(deny);
    expect(announced).toEqual([]);
  });
});
