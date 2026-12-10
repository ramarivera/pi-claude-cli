import { describe, expect, it, vi } from "vitest";
import type {
  ExtensionAPI,
  ExtensionContext,
  ProviderConfig,
} from "@oh-my-pi/pi-coding-agent";
import type { Model } from "@oh-my-pi/pi-ai";
import type {
  ClaudeRuntime,
  HostRoundRequest,
} from "../../../src/contracts/index.js";
import { readRuntimeConfiguration } from "../../../entrypoints/config.js";
vi.mock(
  "@oh-my-pi/pi-utils",
  async () => import("@oh-my-pi/pi-utils/fetch-retry"),
);
vi.mock("@oh-my-pi/pi-ai", async () => {
  const native = await import("@oh-my-pi/pi-ai/utils/event-stream");
  return {
    getBundledModels: () => [],
    createAssistantMessageEventStream: native.createAssistantMessageEventStream,
  };
});
vi.mock("@oh-my-pi/pi-coding-agent", () => ({ VERSION: "18.20.0" }));
import {
  registerOmpAdapter,
  type ToolModeContext,
} from "../../../src/adapters/omp/index.js";

function host(toolMode: (context: ToolModeContext) => "full" | "read-only") {
  let provider: ProviderConfig | undefined;
  const on = vi.fn();
  const requests: HostRoundRequest[] = [];
  const order: string[] = [];
  const runtime: ClaudeRuntime = {
    async *streamRound(request) {
      requests.push(request);
      order.push(`round:${request.settings.toolMode}`);
      yield {
        type: "round_end",
        roundId: request.roundId,
        reason: "stop",
        content: [{ type: "text", text: "done" }],
        pendingToolCallIds: [],
      };
    },
    invalidate: vi.fn(async (_identity, reason) => {
      order.push(`invalidate:${reason}`);
    }),
    close: vi.fn(async () => {}),
    closeAll: vi.fn(async () => {}),
  };
  registerOmpAdapter(
    {
      registerProvider: (_id: string, config: ProviderConfig) => {
        provider = config;
      },
      on,
    } as unknown as ExtensionAPI,
    {
      configuration: readRuntimeConfiguration({}),
      runtimeFactory: async () => runtime,
      toolMode,
    },
  );
  const start = on.mock.calls.find(([name]) => name === "session_start")?.[1];
  start({ type: "session_start" }, {
    cwd: "/host-cwd",
    agent: { kind: "main", id: "Main", name: "main", depth: 0 },
    sessionManager: { getSessionId: () => "host-session" },
    ui: { setStatus: vi.fn() },
  } as unknown as ExtensionContext);
  const round = () =>
    provider!.streamSimple!(
      {
        id: "claude-haiku-4-5",
        api: "pi-claude-cli",
        provider: "pi-claude-cli",
        reasoning: false,
      } as Model,
      { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
      { cwd: "/host-cwd", sessionId: "host-session" },
    ).result();
  return { requests, round, order };
}

describe("OMP tool mode option", () => {
  it("asks the host for each round's mode and sends it with the round", async () => {
    const modes: ("full" | "read-only")[] = ["read-only", "full"];
    const contexts: ToolModeContext[] = [];
    const { requests, round } = host((context) => {
      contexts.push(context);
      return modes.shift()!;
    });
    await round();
    await round();
    expect(requests.map((request) => request.settings.toolMode)).toEqual([
      "read-only",
      "full",
    ]);
    expect(contexts[0]).toEqual({
      sessionId: "host-session",
      cwd: "/host-cwd",
      model: "claude-haiku-4-5",
    });
  });

  it("fails the round on an unknown mode", async () => {
    const { requests, round } = host(() => "write-everything" as "full");
    const message = await round();
    expect(message.errorMessage).toBe(
      "Host tool mode must be full or read-only",
    );
    expect(requests).toEqual([]);
  });

  it("ends the resident session before a round whose mode changed, and only then", async () => {
    const modes: ("full" | "read-only")[] = [
      "read-only",
      "read-only",
      "full",
      "full",
    ];
    const { order, round } = host(() => modes.shift()!);
    for (let index = 0; index < 4; index++) await round();
    expect(order).toEqual([
      "round:read-only",
      "round:read-only",
      "invalidate:reset",
      "round:full",
      "round:full",
    ]);
  });

  it("fails the round when the host's callback returns no mode", async () => {
    const modes = ["read-only", undefined] as ("full" | "read-only")[];
    const { requests, round } = host(() => modes.shift()!);
    await round();
    const message = await round();
    expect(message.errorMessage).toBe(
      "Host tool mode must be full or read-only",
    );
    expect(requests.map((request) => request.settings.toolMode)).toEqual([
      "read-only",
    ]);
  });
});
