import { describe, expect, it, vi } from "vitest";
import type { AssistantMessageEvent, Model } from "@oh-my-pi/pi-ai";
import type {
  ClaudeDriverEvent,
  DriverEventPayload,
  ClaudeRoundEvent,
  ClaudeRuntime,
  HostRoundRequest,
} from "../../../src/contracts/index.js";
import {
  normalizeTranscript,
  toRequest,
} from "../../../src/adapters/omp/request.js";
import { createClaudeEventNormalizer } from "../../../src/core/normalizer.js";
import { messageDigest } from "../../../src/core/history.js";
import { readRuntimeConfiguration } from "../../../entrypoints/config.js";
// Use OMP's actual stream implementation while keeping Bun-only provider modules out of Node's offline runner.
vi.mock(
  "@oh-my-pi/pi-utils",
  async () => import("@oh-my-pi/pi-utils/fetch-retry"),
);
vi.mock("@oh-my-pi/pi-ai", async () => {
  const native = await import("@oh-my-pi/pi-ai/utils/event-stream");
  return {
    createAssistantMessageEventStream: native.createAssistantMessageEventStream,
  };
});
import { projectRound } from "../../../src/adapters/omp/stream.js";
const model = {
  id: "claude",
  api: "pi-claude-cli",
  provider: "pi-claude-cli",
  reasoning: false,
} as Model;
const request = toRequest(
  model,
  {
    messages: [{ role: "user", content: "hello", timestamp: 0 }],
    tools: [
      {
        name: "edit",
        description: "edit",
        parameters: {
          type: "object",
          properties: { input: { type: "string" } },
        },
      },
    ],
  },
  {},
  readRuntimeConfiguration({}),
  { sessionId: "host", branchId: "root", historyRevision: "0" },
  "/project",
);
function driver(event: DriverEventPayload): ClaudeRoundEvent {
  return {
    type: "driver_event",
    roundId: "round",
    event: { ...event, attribution: {}, sequence: 1 } as ClaudeDriverEvent,
  };
}
function runtime(events: ClaudeRoundEvent[]): ClaudeRuntime {
  return {
    async *streamRound(_request: HostRoundRequest) {
      yield* events;
    },
    invalidate: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    closeAll: vi.fn(async () => {}),
  };
}
async function collect(source: ReturnType<typeof projectRound>) {
  const events: AssistantMessageEvent[] = [];
  for await (const event of source) events.push(event);
  return { events, message: await source.result() };
}

describe("native OMP stream projection", () => {
  it.each(["snapshot", "stream"])(
    "preserves redacted thinking history from a native %s",
    async (shape) => {
      const normalizer = createClaudeEventNormalizer({
        tools: [],
        hostMcpServerName: "host",
        requestedModel: model.id,
      });
      const raw =
        shape === "snapshot"
          ? {
              type: "assistant",
              uuid: "redacted-snapshot",
              message: {
                id: "redacted-message",
                content: [{ type: "redacted_thinking", data: "opaque-bytes" }],
                stop_reason: "end_turn",
              },
            }
          : {
              type: "stream_event",
              event: {
                type: "content_block_start",
                index: 0,
                content_block: {
                  type: "redacted_thinking",
                  data: "opaque-bytes",
                },
              },
            };
      if (shape === "stream")
        normalizer.normalize({
          type: "stream_event",
          event: { type: "message_start", message: { id: "redacted-message" } },
        });
      const normalized = normalizer.normalize(raw);
      const contentEvent = normalized.find(
        (event) =>
          event.type === "assistant_snapshot" || event.type === "content_start",
      );
      expect(contentEvent).toBeDefined();
      if (
        !contentEvent ||
        (contentEvent.type !== "assistant_snapshot" &&
          contentEvent.type !== "content_start")
      )
        throw new Error("Missing redacted content");
      const content =
        contentEvent.type === "assistant_snapshot"
          ? contentEvent.content
          : [contentEvent.content];
      const { message } = await collect(
        projectRound(
          model,
          request,
          {},
          runtime([
            ...normalized.map(driver),
            {
              type: "round_end",
              roundId: "round",
              reason: "stop",
              content,
              pendingToolCallIds: [],
            },
          ]),
          { driver: "sdk" },
        ),
      );
      expect(message.content).toEqual([
        { type: "redactedThinking", data: "opaque-bytes" },
      ]);
      const acknowledged = normalizeTranscript({ messages: [message] })[0];
      expect(messageDigest(acknowledged)).toBe(
        messageDigest({ role: "assistant", content, stopReason: "stop" }),
      );
    },
  );
  it("waits through startup diagnostics for one authoritative response ID", async () => {
    const onResponse = vi.fn();
    const observe = vi.fn((event: ClaudeDriverEvent) => {
      if (event.type === "observation")
        expect(onResponse).not.toHaveBeenCalled();
    });
    const result = await collect(
      projectRound(
        model,
        request,
        { onResponse },
        runtime([
          driver({
            type: "observation",
            family: "diagnostic",
            subtype: "startup",
            data: {},
          }),
          driver({
            type: "initialized",
            claudeSessionId: "authoritative-id",
            model: "claude",
            runtimeVersion: "2",
            capabilities: [],
            tools: [],
            mcpServers: [],
          }),
          driver({ type: "message_start", messageId: "m" }),
          {
            type: "round_end",
            roundId: "round",
            reason: "stop",
            content: [{ type: "text", text: "READY" }],
            pendingToolCallIds: [],
          },
        ]),
        { driver: "cli", observe },
      ),
    );
    expect(result.message.stopReason).toBe("stop");
    expect(onResponse).toHaveBeenCalledOnce();
    expect(onResponse.mock.calls[0][0]).toMatchObject({
      status: 0,
      headers: { "x-pi-claude-session-id": "authoritative-id" },
    });
  });
  it("reports a startup transport failure truthfully without a session ID", async () => {
    const onResponse = vi.fn();
    const backend = runtime([
      driver({
        type: "observation",
        family: "diagnostic",
        subtype: "startup",
        data: {},
      }),
      driver({
        type: "session_error",
        error: { code: "transport", message: "startup failed" },
      }),
      {
        type: "round_end",
        roundId: "round",
        reason: "error",
        content: [],
        pendingToolCallIds: [],
        error: { code: "transport", message: "startup failed" },
      },
    ]);
    const result = await collect(
      projectRound(model, request, { onResponse }, backend, {
        driver: "cli",
        claudeSessionId: "stale-id",
      }),
    );
    expect(result.message).toMatchObject({
      stopReason: "error",
      errorMessage: "startup failed",
    });
    expect(onResponse).toHaveBeenCalledOnce();
    expect(onResponse.mock.calls[0][0].status).toBe(0);
    expect(onResponse.mock.calls[0][0].headers).not.toHaveProperty(
      "x-pi-claude-session-id",
    );
    expect(
      result.events.filter((event) => event.type === "error"),
    ).toHaveLength(1);
  });
  it("doesn't report a cached session ID before a replacement session initializes", async () => {
    const onResponse = vi.fn();
    const observe = vi.fn((event: ClaudeDriverEvent) => {
      if (event.type === "observation")
        expect(onResponse).not.toHaveBeenCalled();
    });
    const result = await collect(
      projectRound(
        model,
        request,
        { onResponse },
        runtime([
          driver({
            type: "observation",
            family: "diagnostic",
            subtype: "startup",
            data: {},
          }),
          driver({
            type: "initialized",
            claudeSessionId: "replacement-id",
            model: "claude",
            runtimeVersion: "2",
            capabilities: [],
            tools: [],
            mcpServers: [],
          }),
          {
            type: "round_end",
            roundId: "round",
            reason: "stop",
            content: [],
            pendingToolCallIds: [],
          },
        ]),
        { driver: "cli", claudeSessionId: "cached-old-id", observe },
      ),
    );
    expect(result.message.stopReason).toBe("stop");
    expect(onResponse).toHaveBeenCalledOnce();
    expect(onResponse.mock.calls[0][0].headers["x-pi-claude-session-id"]).toBe(
      "replacement-id",
    );
  });
  it("settles abort during the deferred authoritative response hook once", async () => {
    const controller = new AbortController();
    const onResponse = vi.fn(() => {
      controller.abort();
      return new Promise<void>(() => {});
    });
    const backend = runtime([
      driver({
        type: "observation",
        family: "diagnostic",
        subtype: "startup",
        data: {},
      }),
      driver({
        type: "initialized",
        claudeSessionId: "authoritative-id",
        model: "claude",
        runtimeVersion: "2",
        capabilities: [],
        tools: [],
        mcpServers: [],
      }),
    ]);
    const result = await collect(
      projectRound(
        model,
        { ...request, signal: controller.signal },
        { onResponse },
        backend,
        { driver: "cli" },
      ),
    );
    expect(onResponse).toHaveBeenCalledOnce();
    expect(result.message.stopReason).toBe("aborted");
    expect(
      result.events.filter((event) => event.type === "error"),
    ).toHaveLength(1);
    expect(backend.invalidate).toHaveBeenCalledWith(request.session, "abort");
  });
  it("uses real native streams and emits text/signatures once across deltas and indexed snapshots", async () => {
    const events = [
      driver({
        type: "content_start",
        messageId: "m",
        index: 0,
        content: { type: "text", text: "" },
      }),
      driver({
        type: "content_delta",
        messageId: "m",
        index: 0,
        delta: { kind: "text", text: "hello" },
      }),
      driver({
        type: "assistant_snapshot",
        messageId: "m",
        content: [{ type: "text", text: "hello" }],
        contentIndexes: [0],
      }),
      driver({
        type: "assistant_snapshot",
        messageId: "m",
        content: [{ type: "thinking", thinking: "hmm", signature: "sig" }],
        contentIndexes: [1],
      }),
      {
        type: "round_end" as const,
        roundId: "round",
        reason: "stop" as const,
        pendingToolCallIds: [],
        content: [
          { type: "text" as const, text: "hello" },
          { type: "thinking" as const, thinking: "hmm", signature: "sig" },
        ],
        usage: {
          inputTokens: 10,
          outputTokens: 4,
          cacheReadTokens: 2,
          cacheWriteTokens: 1,
          costUsd: 0.02,
        },
      },
    ];
    const result = await collect(
      projectRound(model, request, {}, runtime(events), { driver: "cli" }),
    );
    expect(result.message.content).toEqual([
      { type: "text", text: "hello" },
      { type: "thinking", thinking: "hmm", thinkingSignature: "sig" },
    ]);
    expect(
      result.events.filter((event) => event.type === "text_delta"),
    ).toHaveLength(1);
    expect(result.events.filter((event) => event.type === "done")).toHaveLength(
      1,
    );
    expect(result.message.usage).toMatchObject({
      input: 10,
      output: 4,
      totalTokens: 17,
      cost: { total: 0.02, input: 0 },
    });
  });
  it("exposes truthful initialized response metadata before content and fails callback errors safely", async () => {
    const init = driver({
      type: "initialized",
      claudeSessionId: "claude-id",
      model: "claude",
      runtimeVersion: "2",
      capabilities: [],
      tools: [],
      mcpServers: [],
    });
    const onResponse = vi.fn(
      async (_response: import("@oh-my-pi/pi-ai").ProviderResponseMetadata) => {
        throw new Error("observer broke");
      },
    );
    const backend = runtime([init]);
    const result = await collect(
      projectRound(model, request, { onResponse }, backend, { driver: "sdk" }),
    );
    expect(onResponse).toHaveBeenCalledOnce();
    expect(onResponse.mock.calls[0]?.[0]).toMatchObject({
      status: 0,
      headers: {
        "x-pi-claude-driver": "sdk",
        "x-pi-claude-transport": "sdk",
        "x-pi-claude-session-id": "claude-id",
      },
    });
    expect(result.message).toMatchObject({
      stopReason: "error",
      errorMessage: "observer broke",
    });
    expect(
      result.events.filter((event) => event.type === "error"),
    ).toHaveLength(1);
    expect(backend.invalidate).toHaveBeenCalled();
  });
  it("emits only active parked host tools with canonical ids and native arguments", async () => {
    const call = {
      type: "tool_call" as const,
      id: "canonical",
      name: "edit",
      arguments: { input: "12:AB|replacement" },
    };
    const result = await collect(
      projectRound(
        model,
        request,
        {},
        runtime([
          driver({
            type: "assistant_snapshot",
            messageId: "m",
            content: [call],
          }),
          driver({ type: "host_tool_request", call }),
          {
            type: "round_end",
            roundId: "round",
            reason: "toolUse",
            pendingToolCallIds: ["canonical"],
            content: [call],
          },
        ]),
        { driver: "cli" },
      ),
    );
    expect(result.message.content).toEqual([
      {
        type: "toolCall",
        id: "canonical",
        name: "edit",
        arguments: { input: "12:AB|replacement" },
      },
    ]);
    expect(
      result.events.filter((event) => event.type === "toolcall_end"),
    ).toHaveLength(1);
    const bad = await collect(
      projectRound(
        model,
        request,
        {},
        runtime([
          driver({
            type: "host_tool_request",
            call: { ...call, name: "inactive" },
          }),
        ]),
        { driver: "cli" },
      ),
    );
    expect(bad.message.stopReason).toBe("error");
    expect(bad.message.errorMessage).toContain("inactive OMP tool");
  });
  it("doesn't add cumulative turn_end usage to incremental round usage", async () => {
    const result = await collect(
      projectRound(
        model,
        request,
        {},
        runtime([
          driver({
            type: "turn_end",
            status: "success",
            subtype: "success",
            isError: false,
            usage: {
              inputTokens: 27,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            },
          }),
          {
            type: "round_end",
            roundId: "round",
            reason: "stop",
            content: [],
            pendingToolCallIds: [],
            usage: {
              inputTokens: 5,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            },
          },
        ]),
        { driver: "cli" },
      ),
    );
    expect(result.message.usage.input).toBe(5);
  });
  it("streams snapshot-only text/thinking suffixes and appends split signatures", async () => {
    const result = await collect(
      projectRound(
        model,
        request,
        {},
        runtime([
          driver({
            type: "content_start",
            messageId: "m",
            index: 0,
            content: { type: "thinking", thinking: "" },
          }),
          driver({
            type: "content_delta",
            messageId: "m",
            index: 0,
            delta: { kind: "signature", signature: "part1" },
          }),
          driver({
            type: "content_delta",
            messageId: "m",
            index: 0,
            delta: { kind: "signature", signature: "part2" },
          }),
          driver({
            type: "assistant_snapshot",
            messageId: "m",
            contentIndexes: [0, 1],
            content: [
              {
                type: "thinking",
                thinking: "thought",
                signature: "part1part2",
              },
              { type: "text", text: "hello" },
            ],
          }),
          driver({
            type: "assistant_snapshot",
            messageId: "m",
            contentIndexes: [1],
            content: [{ type: "text", text: "hello world" }],
          }),
          {
            type: "round_end",
            roundId: "round",
            reason: "stop",
            pendingToolCallIds: [],
            content: [
              {
                type: "thinking",
                thinking: "thought",
                signature: "part1part2",
              },
              { type: "text", text: "hello world" },
            ],
          },
        ]),
        { driver: "cli" },
      ),
    );
    expect(
      result.events
        .filter((event) => event.type === "text_delta")
        .map((event) => event.delta),
    ).toEqual(["hello", " world"]);
    expect(
      result.events
        .filter((event) => event.type === "thinking_delta")
        .map((event) => event.delta),
    ).toEqual(["thought"]);
    expect(result.message.content[0]).toMatchObject({
      thinkingSignature: "part1part2",
    });
  });
  it.each(["conflict", "after-end"])(
    "rejects %s snapshot rewrites with one error terminal",
    async (kind) => {
      const events: ClaudeRoundEvent[] = [
        driver({
          type: "assistant_snapshot",
          messageId: "m",
          content: [{ type: "text", text: "hello" }],
        }),
      ];
      if (kind === "after-end")
        events.push(driver({ type: "content_end", messageId: "m", index: 0 }));
      events.push(
        driver({
          type: "assistant_snapshot",
          messageId: "m",
          content: [
            {
              type: "text",
              text: kind === "conflict" ? "wrong" : "hello changed",
            },
          ],
        }),
      );
      const result = await collect(
        projectRound(model, request, {}, runtime(events), { driver: "cli" }),
      );
      expect(result.message.stopReason).toBe("error");
      expect(result.message.content).toEqual([{ type: "text", text: "hello" }]);
      expect(
        result.events.filter((event) => event.type === "error"),
      ).toHaveLength(1);
    },
  );
  it("keeps agent-id-only child content out of the main stream and retains progress attribution", async () => {
    const child = driver({
      type: "assistant_snapshot",
      messageId: "child",
      content: [{ type: "text", text: "child-only" }],
    });
    if (child.type === "driver_event")
      child.event.attribution = { agentId: "child-id", taskId: "task" };
    const observe = vi.fn();
    const result = await collect(
      projectRound(
        model,
        request,
        {},
        runtime([
          child,
          {
            type: "round_end",
            roundId: "round",
            reason: "stop",
            pendingToolCallIds: [],
            content: [{ type: "text", text: "main" }],
          },
        ]),
        { driver: "cli", observe },
      ),
    );
    expect(result.message.content).toEqual([{ type: "text", text: "main" }]);
    expect(observe).toHaveBeenCalledWith(
      expect.objectContaining({
        attribution: { agentId: "child-id", taskId: "task" },
      }),
    );
  });
  it("reports the same authoritative resident id on a later round without another init", async () => {
    const onResponse = vi.fn();
    const first = driver({
      type: "initialized",
      claudeSessionId: "resident-id",
      model: "claude",
      runtimeVersion: "2",
      capabilities: [],
      tools: [],
      mcpServers: [],
    });
    const next = driver({ type: "message_start", messageId: "next" });
    if (next.type === "driver_event")
      next.event.attribution.claudeSessionId = "resident-id";
    for (const event of [first, next])
      await collect(
        projectRound(
          model,
          request,
          { onResponse },
          runtime([
            event,
            {
              type: "round_end",
              roundId: "round",
              reason: "stop",
              content: [],
              pendingToolCallIds: [],
            },
          ]),
          { driver: "cli" },
        ),
      );
    expect(onResponse).toHaveBeenCalledTimes(2);
    expect(
      onResponse.mock.calls.map(
        ([response]) => response.headers["x-pi-claude-session-id"],
      ),
    ).toEqual(["resident-id", "resident-id"]);
  });

  it("reports per-call usage, unchanged modelUsage, and unknown-cost status via onRoundUsage including on abort", async () => {
    const onRoundUsage = vi.fn();
    const modelUsage = {
      "claude-sonnet-4-6": { inputTokens: 120, outputTokens: 9 },
    };
    const callUsage = [
      {
        messageId: "m1",
        model: "claude-sonnet-4-6",
        usage: {
          inputTokens: 120,
          outputTokens: 9,
          cacheReadTokens: 10,
          cacheWriteTokens: 5,
          cacheCreationEphemeral5mInputTokens: 3,
          cacheCreationEphemeral1hInputTokens: 2,
        },
      },
    ];
    const result = await collect(
      projectRound(
        model,
        request,
        {},
        runtime([
          {
            type: "round_end",
            roundId: "round-abort",
            reason: "aborted",
            content: [],
            pendingToolCallIds: [],
            model: "claude-sonnet-4-6",
            usage: {
              inputTokens: 120,
              outputTokens: 9,
              cacheReadTokens: 10,
              cacheWriteTokens: 5,
              modelUsage,
            },
            callUsage,
            error: { code: "aborted", message: "Interrupted" },
          },
        ]),
        { driver: "sdk", onRoundUsage },
      ),
    );
    expect(result.message.stopReason).toBe("aborted");
    expect(result.message.usage.input).toBe(120);
    expect(result.message.usage.output).toBe(9);
    expect(result.message.usage.cost.total).toBe(0);
    expect(
      (
        result.message as import("../../../src/adapters/omp/stream.js").OmpAssistantMessageWithUsage
      ).claudeUsage,
    ).toEqual({
      calls: callUsage,
      modelUsage,
    });
    expect(
      "costUsd" in
        ((
          result.message as import("../../../src/adapters/omp/stream.js").OmpAssistantMessageWithUsage
        ).claudeUsage ?? {}),
    ).toBe(false);
    expect(onRoundUsage).toHaveBeenCalledOnce();
    expect(onRoundUsage).toHaveBeenCalledWith({
      roundId: "round-abort",
      reason: "aborted",
      model: "claude-sonnet-4-6",
      usage: {
        inputTokens: 120,
        outputTokens: 9,
        cacheReadTokens: 10,
        cacheWriteTokens: 5,
        modelUsage,
      },
      callUsage,
      costKnown: false,
    });
  });

  it("reports costKnown false via onRoundUsage when a round throws before round_end", async () => {
    const onRoundUsage = vi.fn();
    const broken: ClaudeRuntime = {
      streamRound() {
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () => Promise.reject(new Error("stream exploded")),
            };
          },
        };
      },
      invalidate: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      closeAll: vi.fn(async () => {}),
    };
    const result = await collect(
      projectRound(model, request, {}, broken, { driver: "sdk", onRoundUsage }),
    );
    expect(result.message.stopReason).toBe("error");
    expect(onRoundUsage).toHaveBeenCalledWith({
      roundId: request.roundId,
      reason: "error",
      model: model.id,
      costKnown: false,
    });
  });

  it("updates partial usage and claudeUsage incrementally before round_end so early abort keeps observed call counts", async () => {
    const result = await collect(
      projectRound(
        model,
        request,
        {},
        runtime([
          driver({
            type: "message_start",
            messageId: "m1",
            model: "claude-sonnet-4-6",
            usage: {
              inputTokens: 55,
              outputTokens: 1,
              cacheReadTokens: 8,
              cacheWriteTokens: 12,
              cacheCreationEphemeral5mInputTokens: 7,
              cacheCreationEphemeral1hInputTokens: 5,
            },
          }),
          driver({
            type: "content_start",
            messageId: "m1",
            index: 0,
            content: { type: "text", text: "" },
          }),
          driver({
            type: "content_delta",
            messageId: "m1",
            index: 0,
            delta: { kind: "text", text: "partial" },
          }),
          driver({
            type: "message_end",
            messageId: "m1",
            usage: {
              inputTokens: 55,
              outputTokens: 9,
              cacheReadTokens: 8,
              cacheWriteTokens: 12,
              cacheCreationEphemeral5mInputTokens: 7,
              cacheCreationEphemeral1hInputTokens: 5,
            },
          }),
          {
            type: "round_end",
            roundId: "round-inc",
            reason: "stop",
            content: [{ type: "text", text: "partial" }],
            pendingToolCallIds: [],
            model: "claude-sonnet-4-6",
            usage: {
              inputTokens: 55,
              outputTokens: 9,
              cacheReadTokens: 8,
              cacheWriteTokens: 12,
            },
          },
        ]),
        { driver: "sdk" },
      ),
    );
    const delta = result.events.find((e) => e.type === "text_delta");
    expect(delta && "partial" in delta ? delta.partial.usage.input : 0).toBe(
      55,
    );
    const partialWithUsage =
      delta && "partial" in delta
        ? (delta.partial as import("../../../src/adapters/omp/stream.js").OmpAssistantMessageWithUsage)
        : undefined;
    expect(partialWithUsage?.claudeUsage?.calls).toEqual([
      {
        messageId: "m1",
        model: "claude-sonnet-4-6",
        usage: {
          inputTokens: 55,
          outputTokens: 1,
          cacheReadTokens: 8,
          cacheWriteTokens: 12,
          cacheCreationEphemeral5mInputTokens: 7,
          cacheCreationEphemeral1hInputTokens: 5,
        },
      },
    ]);
  });

  it("isolates synchronous and async onRoundUsage failures on normal and error terminals", async () => {
    const syncThrowResult = await collect(
      projectRound(
        model,
        request,
        {},
        runtime([
          {
            type: "round_end",
            roundId: "round-sync-throw",
            reason: "stop",
            content: [{ type: "text", text: "ok" }],
            pendingToolCallIds: [],
          },
        ]),
        {
          driver: "sdk",
          onRoundUsage() {
            throw new Error("observer boom");
          },
        },
      ),
    );
    expect(syncThrowResult.message.stopReason).toBe("stop");
    expect(syncThrowResult.message.content).toEqual([
      { type: "text", text: "ok" },
    ]);

    const asyncRejectResult = await collect(
      projectRound(
        model,
        request,
        {},
        runtime([
          {
            type: "round_end",
            roundId: "round-async-reject",
            reason: "stop",
            content: [{ type: "text", text: "ok-async" }],
            pendingToolCallIds: [],
          },
        ]),
        {
          driver: "sdk",
          onRoundUsage() {
            return Promise.reject(new Error("async observer boom")) as never;
          },
        },
      ),
    );
    expect(asyncRejectResult.message.stopReason).toBe("stop");

    const throwingRuntime: ClaudeRuntime = {
      streamRound() {
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () => Promise.reject(new Error("transport failed")),
            };
          },
        };
      },
      invalidate: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      closeAll: vi.fn(async () => {}),
    };
    const errorThrowResult = await collect(
      projectRound(model, request, {}, throwingRuntime, {
        driver: "cli",
        onRoundUsage() {
          throw new Error("observer error path boom");
        },
      }),
    );
    expect(errorThrowResult.message.stopReason).toBe("error");
    expect(errorThrowResult.message.errorMessage).toContain("transport failed");
  });
});
