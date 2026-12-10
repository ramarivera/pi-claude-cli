import { describe, expect, it, vi } from "vitest";
import type {
  ExtensionAPI,
  ExtensionContext,
  ProviderConfig,
} from "@oh-my-pi/pi-coding-agent";
import type { Model } from "@oh-my-pi/pi-ai";
import type {
  AuthRequestContext,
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
    getBundledModels: () => [
      {
        id: "claude-haiku-4-5",
        name: "Haiku",
        reasoning: false,
        input: ["text", "image"],
        cost: {},
        contextWindow: 200000,
        maxTokens: 64000,
      },
    ],
    createAssistantMessageEventStream: native.createAssistantMessageEventStream,
  };
});
vi.mock("@oh-my-pi/pi-coding-agent", () => ({ VERSION: "18.20.0" }));
import {
  registerOmpAdapter,
  validateHostAuth,
} from "../../../src/adapters/omp/index.js";

const model = {
  id: "claude-haiku-4-5",
  api: "pi-claude-cli",
  provider: "pi-claude-cli",
  reasoning: false,
} as Model;

function host(
  options: Parameters<typeof registerOmpAdapter>[1],
  reasons: ("stop" | "error")[] = [],
) {
  let provider: ProviderConfig | undefined;
  const on = vi.fn();
  const api = {
    registerProvider: (_id: string, config: ProviderConfig) => {
      provider = config;
    },
    on,
  } as unknown as ExtensionAPI;
  const requests: HostRoundRequest[] = [];
  const backend: ClaudeRuntime = {
    async *streamRound(request) {
      requests.push(request);
      yield {
        type: "round_end",
        roundId: request.roundId,
        reason: reasons[requests.length - 1] ?? "stop",
        content: [{ type: "text", text: "done" }],
        pendingToolCallIds: [],
      };
    },
    invalidate: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    closeAll: vi.fn(async () => {}),
  };
  registerOmpAdapter(api, {
    runtimeFactory: async () => backend,
    ...options,
  });
  const start = on.mock.calls.find(
    ([name]) => name === "session_start",
  )?.[1] as (event: unknown, ctx: ExtensionContext) => void;
  start({ type: "session_start" }, {
    cwd: "/host-cwd",
    agent: { kind: "main", id: "Main", name: "main", depth: 0 },
    sessionManager: { getSessionId: () => "host-session" },
    ui: { setStatus: vi.fn() },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimer: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
  } as unknown as ExtensionContext);
  const round = async (extra: Record<string, unknown> = {}) => {
    if (!provider?.streamSimple) throw new Error("Provider missing");
    const stream = provider.streamSimple(
      model,
      { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
      { cwd: "/host-cwd", sessionId: "host-session", ...extra },
    );
    return stream.result();
  };
  return { requests, round };
}

describe("host-supplied credentials", () => {
  it("asks the host when a session starts and again after a reset, never mid-session", async () => {
    const contexts: AuthRequestContext[] = [];
    let key = 0;
    const auth = vi.fn((context: AuthRequestContext) => {
      contexts.push(context);
      key++;
      return {
        mode: "api-key" as const,
        apiKey: `session-key-${key}`,
        baseUrl: "http://127.0.0.1:9/relay",
      };
    });
    // Round 1 fails, which resets the session; rounds 2 and 3 share one session.
    const { requests, round } = host(
      { auth, configuration: readRuntimeConfiguration({}, { auth: "host" }) },
      ["error", "stop", "stop"],
    );
    await round();
    await round();
    await round();
    expect(auth).toHaveBeenCalledTimes(2);
    expect(contexts[0]).toEqual({
      sessionId: "host-session",
      cwd: "/host-cwd",
      model: "claude-haiku-4-5",
    });
    expect(requests.map((request) => request.auth)).toEqual([
      {
        mode: "api-key",
        apiKey: "session-key-1",
        baseUrl: "http://127.0.0.1:9/relay",
      },
      {
        mode: "api-key",
        apiKey: "session-key-2",
        baseUrl: "http://127.0.0.1:9/relay",
      },
      {
        mode: "api-key",
        apiKey: "session-key-2",
        baseUrl: "http://127.0.0.1:9/relay",
      },
    ]);
  });

  it("times out a credential lookup that never settles, before any runtime round", async () => {
    const { requests, round } = host({
      auth: () => new Promise<never>(() => {}),
      configuration: readRuntimeConfiguration({}, { auth: "host" }),
    });
    const message = await round({ streamFirstEventTimeoutMs: 5 });
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("first event timeout");
    expect(requests).toEqual([]);
  });

  it("does not need environment credentials when the host supplies them", () => {
    expect(() =>
      readRuntimeConfiguration({ PI_CLAUDE_AUTH: "api-key" }),
    ).toThrow("requires ANTHROPIC_API_KEY");
    expect(
      readRuntimeConfiguration(
        { PI_CLAUDE_AUTH: "api-key", PI_CLAUDE_DRIVER: "sdk" },
        { auth: "host" },
      ),
    ).toMatchObject({ driver: "sdk", auth: { mode: "claude-login" } });
  });

  it("fails the round without calling Claude when host credentials are invalid", async () => {
    const { requests, round } = host({
      auth: async () => ({ mode: "api-key", apiKey: "" }),
      configuration: readRuntimeConfiguration({}, { auth: "host" }),
    });
    const message = await round();
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toBe(
      "Host api-key auth requires a nonempty key",
    );
    expect(requests).toEqual([]);
  });

  it("keeps the configured environment credentials when no provider is given", async () => {
    const { requests, round } = host({
      configuration: readRuntimeConfiguration({
        PI_CLAUDE_AUTH: "api-key",
        ANTHROPIC_API_KEY: "environment-key",
      }),
    });
    await round();
    expect(requests[0]?.auth).toEqual({
      mode: "api-key",
      apiKey: "environment-key",
      baseUrl: undefined,
    });
  });

  it.each([
    [{ mode: "claude-login" }, { mode: "claude-login" }],
    [
      { mode: "api-key", apiKey: "k", baseUrl: "https://example.test/v1" },
      { mode: "api-key", apiKey: "k", baseUrl: "https://example.test/v1" },
    ],
  ])("accepts %j", (value, expected) => {
    expect(validateHostAuth(value)).toEqual(expected);
  });

  it.each([
    [undefined, "Host auth must be claude-login or api-key"],
    [{ mode: "oauth" }, "Host auth must be claude-login or api-key"],
    [{ mode: "api-key" }, "Host api-key auth requires a nonempty key"],
    [
      { mode: "api-key", apiKey: "k", baseUrl: "file:///etc/passwd" },
      "Host api-key auth base URL must be HTTP or HTTPS",
    ],
  ])("refuses %j", (value, message) => {
    expect(() => validateHostAuth(value)).toThrow(message);
  });
});
