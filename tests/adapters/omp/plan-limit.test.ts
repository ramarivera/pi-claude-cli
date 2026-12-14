import { issuePrompt } from "../../../src/drivers/prompt-receipts.js";
import {
  createOmpEventNormalizer,
  verifiedPlanLimit,
} from "../../../src/adapters/omp/plan-limit.js";
import {
  hostRequest,
  sessionRequest,
} from "../../support/production-drivers.js";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import type { Model } from "@oh-my-pi/pi-ai";
import type {
  DriverKind,
  ProcessSpawner,
} from "../../../src/contracts/index.js";
import { readRuntimeConfiguration } from "../../../entrypoints/config.js";
import { registerOmpAdapter } from "../../../src/adapters/omp/index.js";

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

type Packet = Record<string, unknown>;
const reset = 1_900_000_000;
const windowInfo = {
  status: "rejected",
  rateLimitType: "five_hour",
  isUsingOverage: false,
  resetsAt: reset,
};
function packets(uuid: string, session_id = randomUUID()) {
  const init: Packet = {
    type: "system",
    subtype: "init",
    user_message_uuids: [uuid],
    session_id,
    uuid: randomUUID(),
    model: "claude",
    tools: [],
    mcp_servers: [],
    claude_code_version: "2.1.332",
    apiKeySource: "none",
  };
  const echo = {
    session_id,
    user_message_uuid: uuid,
    user_message_uuids: [uuid],
    api_error: "usage_limit_reached",
  };
  const assistant: Packet = {
    ...echo,
    type: "assistant",
    uuid: randomUUID(),
    parent_tool_use_id: null,
    error: "rate_limit",
    is_api_error_message: true,
    api_error_params: { rate_limit_info: windowInfo },
    message: {
      id: "msg-failure",
      role: "assistant",
      model: "<synthetic>",
      stop_reason: "stop_sequence",
      stop_sequence: "",
      content: [{ type: "text", text: "Synthetic plan limit" }],
    },
  };
  const result: Packet = {
    ...echo,
    type: "result",
    uuid: randomUUID(),
    subtype: "success",
    is_error: true,
    terminal_reason: "api_error",
    api_error_status: 429,
    result: "Synthetic plan limit",
    num_turns: 1,
  };
  return { init, assistant, result };
}

interface Scenario {
  init?: Packet;
  info?: Packet;
  assistant?: Packet;
  result?: Packet;
  before?: Packet;
  between?: Packet;
  noResult?: boolean;
  delayed?: boolean;
  eof?: boolean;
  toolStep?: boolean;
  apiKey?: boolean;
  subagent?: boolean;
  replay?: boolean;
  later?: "init" | "resident";
  zero?: boolean;
}

// Exercise both real driver write paths, including the installed SDK's query
// and its NDJSON reader. Only the child process and host catalog are doubles.
async function reply(driver: DriverKind, scenario: Scenario = {}) {
  const prompts: Packet[] = [];
  let spawns = 0;
  const spawnProcess: ProcessSpawner = () => {
    spawns++;
    const session = randomUUID();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      killed: false,
      exitCode: null as number | null,
      kill() {
        if (child.exitCode !== null) return false;
        child.exitCode = 0;
        stdout.end();
        child.emit("exit", 0, null);
        return true;
      },
    });
    stdin.on("finish", () => child.kill());
    const send = (packet: Packet) => {
      if (!stdout.writableEnded) stdout.write(JSON.stringify(packet) + "\n");
    };
    stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split("\n")) {
        const input = JSON.parse(line) as Packet;
        if (input.type === "control_request") {
          send({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: input.request_id,
              response: { commands: [], models: [], agents: [], account: {} },
            },
          });
        } else if (input.type === "user") {
          prompts.push(input);
          const { init, assistant, result } = packets(
            String(input.uuid),
            session,
          );
          if (scenario.later && prompts.length === 1) {
            send(init);
            const echo = {
              session_id: session,
              user_message_uuid: input.uuid,
              user_message_uuids: [input.uuid],
            };
            send({
              ...echo,
              type: "assistant",
              parent_tool_use_id: null,
              uuid: randomUUID(),
              message: {
                id: "msg-earlier",
                role: "assistant",
                model: "claude",
                content: [{ type: "text", text: "earlier answer" }],
                stop_reason: "end_turn",
                usage: { input_tokens: 3, output_tokens: 2 },
              },
            });
            send({
              ...echo,
              type: "result",
              uuid: randomUUID(),
              subtype: "success",
              is_error: false,
              result: "earlier answer",
            });
            continue;
          }
          if (scenario.later !== "resident")
            send({ ...init, ...scenario.init });
          if (scenario.zero)
            assistant.message = {
              ...(assistant.message as Packet),
              usage: {
                input_tokens: 0,
                output_tokens: 0,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                cache_creation: {
                  ephemeral_5m_input_tokens: 0,
                  ephemeral_1h_input_tokens: 0,
                },
              },
            };
          send({
            type: "system",
            subtype: "status",
            status: "requesting",
            session_id: init.session_id,
            uuid: randomUUID(),
            user_message_uuids: [input.uuid],
          });
          if (scenario.toolStep) {
            send({
              type: "assistant",
              uuid: randomUUID(),
              session_id: session,
              parent_tool_use_id: null,
              user_message_uuid: input.uuid,
              user_message_uuids: [input.uuid],
              message: {
                id: "msg-read",
                role: "assistant",
                model: "claude",
                stop_reason: "tool_use",
                content: [
                  {
                    type: "tool_use",
                    id: "tool-read",
                    name: "Read",
                    input: {},
                  },
                ],
              },
            });
            send({
              type: "user",
              uuid: randomUUID(),
              session_id: session,
              parent_tool_use_id: null,
              message: {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: "tool-read",
                    content: "ok",
                  },
                ],
              },
            });
          }
          if (scenario.before)
            send({ session_id: init.session_id, ...scenario.before });
          send({
            ...assistant,
            api_error_params: {
              rate_limit_info: { ...windowInfo, ...scenario.info },
            },
            ...scenario.assistant,
          });
          if (scenario.between)
            send({ session_id: init.session_id, ...scenario.between });
          if (scenario.eof) setImmediate(() => child.kill());
          else if (scenario.noResult) setTimeout(() => child.kill(), 1200);
          else if (scenario.delayed)
            setTimeout(() => send({ ...result, ...scenario.result }), 1200);
          else setImmediate(() => send({ ...result, ...scenario.result }));
        }
      }
    });
    return child;
  };
  const configuration = readRuntimeConfiguration({ PI_CLAUDE_DRIVER: driver });
  configuration.driverOptions = {
    spawnProcess,
    executable: fileURLToPath(
      new URL("../../drivers/cli/offline-claude.mjs", import.meta.url),
    ),
    inheritEnvironment: false,
    environment: { PATH: process.env.PATH, HOME: tmpdir() },
    shutdownTimeoutMs: 500,
  };
  if (scenario.apiKey)
    configuration.auth = { mode: "api-key", apiKey: "offline-placeholder" };
  let provider: ProviderConfig | undefined;
  const on = vi.fn();
  const api = {
    on,
    events: { emit: vi.fn() },
    logger: { debug: vi.fn() },
    registerProvider: (_name: string, config: ProviderConfig) => {
      provider = config;
    },
  } as unknown as ExtensionAPI;
  registerOmpAdapter(api, { configuration });
  const start = on.mock.calls.find(([name]) => name === "session_start")?.[1];
  start(
    { type: "session_start" },
    {
      cwd: tmpdir(),
      agent: { kind: scenario.subagent ? "sub" : "main", id: "Main", depth: 0 },
      sessionManager: { getSessionId: () => "test" },
      ui: { setStatus: vi.fn() },
    },
  );
  const model = {
    id: "claude",
    api: "pi-claude-cli",
    provider: "pi-claude-cli",
    reasoning: false,
  } as Model;
  const options = { sessionId: "test", cwd: tmpdir() };
  const earlier = {
    role: "user" as const,
    content: "earlier question",
    timestamp: 0,
  };
  const history = scenario.replay
    ? [{ role: "user" as const, content: "earlier", timestamp: 0 }]
    : [];
  const previous = scenario.later
    ? await provider
        ?.streamSimple?.(model, { messages: [...history, earlier] }, options)
        .result()
    : undefined;
  if (scenario.later) {
    expect(previous?.stopReason).toBe("stop");
    expect(previous).not.toHaveProperty("nativeFailure");
    expect(previous).toHaveProperty(
      "claudeUsage.calls.0.usage.outputTokens",
      2,
    );
  }
  const stream = provider?.streamSimple?.(
    model,
    {
      messages: [
        ...history,
        ...(previous ? [earlier, previous] : []),
        { role: "user", content: "hello", timestamp: 1 },
      ],
    },
    options,
  );
  if (!stream) throw new Error("Missing registered provider");
  const terminals = [];
  for await (const event of stream) {
    if (event.type === "error" || event.type === "done") terminals.push(event);
    else expect(event.partial).not.toHaveProperty("nativeFailure");
  }
  const message = await stream.result();
  expect(terminals).toEqual([
    { type: "error", reason: "error", error: message },
  ]);
  expect(spawns).toBe(1);
  expect(prompts, message.errorMessage).toHaveLength(scenario.later ? 2 : 1);
  if (scenario.replay && scenario.later) {
    expect(JSON.stringify(prompts[0].message)).toContain("earlier");
    expect(JSON.stringify(prompts[1].message)).not.toContain("earlier");
  }
  if (scenario.later) expect(prompts[1].uuid).not.toBe(prompts[0].uuid);
  if (!scenario.apiKey) expect(prompts[0].uuid).toMatch(/^[a-f0-9-]{36}$/);
  else expect(prompts[0]).not.toHaveProperty("uuid");
  expect(message.stopReason).toBe("error");
  expect(message.errorMessage).toBe("Synthetic plan limit");
  return message;
}

describe.each(["sdk", "cli"] as const)("%s subscription refusal", (driver) => {
  it.each(["init", "resident"] as const)(
    "classifies a later prompt in one process with %s and no usage carryover",
    async (later) => {
      const message = await reply(driver, {
        later,
        between: {
          type: "stream_event",
          uuid: randomUUID(),
          parent_tool_use_id: null,
          event: { type: "ping" },
        },
      });
      expect(message).toHaveProperty("nativeFailure", {
        kind: "plan_limit",
        resetsAt: reset,
      });
      expect(message).not.toHaveProperty("claudeUsage.calls");
      expect(message.usage.totalTokens).toBe(0);
    },
  );
  it("retains reported zero-token usage without inventing tokens", async () => {
    const message = await reply(driver, {
      zero: true,
      between: { type: "system", subtype: "status", status: null },
    });
    expect(message).toHaveProperty("nativeFailure.kind", "plan_limit");
    expect(message).toHaveProperty("claudeUsage.calls", [
      {
        messageId: "msg-failure",
        model: "<synthetic>",
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cacheCreationEphemeral5mInputTokens: 0,
          cacheCreationEphemeral1hInputTokens: 0,
        },
      },
    ]);
  });
  it("waits for the matching failed result and publishes the reset only on the final error", async () => {
    expect(await reply(driver)).toHaveProperty("nativeFailure", {
      kind: "plan_limit",
      resetsAt: reset,
    });
  });
  it.each(["seven_day_opus", "seven_day_sonnet"])(
    "uses only the %s request reset even with a delayed diagnostic",
    async (rateLimitType) => {
      expect(
        await reply(driver, {
          info: { rateLimitType },
          before: {
            type: "rate_limit_event",
            uuid: randomUUID(),
            rate_limit_info: { ...windowInfo, resetsAt: reset + 1 },
          },
        }),
      ).toHaveProperty("nativeFailure", {
        kind: "plan_limit",
        resetsAt: reset,
      });
    },
  );
  it.each([undefined, -1, 1.5, Number.MAX_SAFE_INTEGER, "1900000000"])(
    "omits an unknown or invalid reset %s",
    async (resetsAt) => {
      expect(
        await reply(driver, { info: { resetsAt, rateLimitType: "seven_day" } }),
      ).toHaveProperty("nativeFailure", { kind: "plan_limit" });
    },
  );
  it("uses only the plan reset when extra usage is disabled", async () => {
    const info = {
      overageStatus: "rejected",
      overageDisabledReason: "org_level_disabled",
      overageResetsAt: reset + 3600,
    };
    expect(await reply(driver, { info })).toHaveProperty("nativeFailure", {
      kind: "plan_limit",
      resetsAt: reset,
    });
    expect(
      await reply(driver, { info: { ...info, resetsAt: undefined } }),
    ).toHaveProperty("nativeFailure", { kind: "plan_limit" });
  });
  it("checks a fresh prompt after a history-bearing write", async () => {
    expect(
      await reply(driver, { replay: true, later: "resident" }),
    ).toHaveProperty("nativeFailure.kind", "plan_limit");
  });
  it("keeps the original error on EOF before a result", async () => {
    expect(await reply(driver, { eof: true })).not.toHaveProperty(
      "nativeFailure",
    );
  });
  it("requires both matching echoes after native tool progress", async () => {
    expect(await reply(driver, { toolStep: true })).toHaveProperty(
      "nativeFailure.kind",
      "plan_limit",
    );
  });
  it("preserves delayed terminal usage and cost on the verified failure", async () => {
    const message = await reply(driver, {
      delayed: true,
      result: {
        usage: { input_tokens: 4, output_tokens: 2 },
        total_cost_usd: 0.125,
      },
    });
    expect(message).toHaveProperty("nativeFailure.kind", "plan_limit");
    expect(message.usage.totalTokens).toBe(6);
    expect(message.usage.cost.total).toBe(0.125);
    expect(message).toHaveProperty("claudeUsage.costUsd", 0.125);
    expect(message).not.toHaveProperty("claudeUsage.calls");
  });
  it("identifies the requested model on a verified synthetic refusal", async () => {
    expect((await reply(driver)).model).toBe("claude");
  });
  const negative: [string, Scenario][] = [
    [
      "missing rejection echo after tool",
      {
        toolStep: true,
        assistant: {
          user_message_uuid: undefined,
          user_message_uuids: undefined,
        },
      },
    ],
    [
      "foreign tool result",
      {
        before: {
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "other" }],
          },
        },
      },
    ],
    ["unknown reason", { info: { overageDisabledReason: "future_reason" } }],
    [
      "extra spend cap",
      { info: { overageDisabledReason: "org_spend_cap_reached" } },
    ],
    [
      "extra credits exhausted",
      { info: { overageDisabledReason: "out_of_credits" } },
    ],
    ["active extra usage", { info: { overageInUse: true } }],
    ["invalid extra usage status", { info: { overageStatus: "unknown" } }],
    ["unverified native session", { init: { apiKeySource: undefined } }],
    [
      "stale lifecycle list",
      {
        before: {
          type: "system",
          subtype: "status",
          status: "requesting",
          user_message_uuids: [randomUUID(), randomUUID()],
        },
      },
    ],
    ["historical initialization", { init: { historical: true } }],
    ["historical assistant", { assistant: { historical: true } }],
    ["historical terminal", { result: { historical: true } }],
    ["stale init stamp", { init: { user_message_uuids: [randomUUID()] } }],
    [
      "interleaved requesting",
      {
        before: {
          type: "system",
          subtype: "status",
          status: "requesting",
          user_message_uuids: [randomUUID()],
        },
      },
    ],
    [
      "other message stream",
      {
        between: {
          type: "stream_event",
          event: { type: "message_start", message: { id: "other" } },
        },
      },
    ],
    ["API-key auth", { apiKey: true }],
    ["API-key initialization", { init: { apiKeySource: "ANTHROPIC_API_KEY" } }],
    ["replayed initialization", { init: { isReplay: true } }],
    ["host subagent", { subagent: true }],
    ["replayed transcript", { replay: true }],
    [
      "interrupted turn replay",
      { assistant: { resume_reason: "interrupted_turn" } },
    ],
    ["stale result", { result: { resume_reason: "host_draining" } }],
    ["wrong assistant session", { assistant: { session_id: randomUUID() } }],
    ["wrong result session", { result: { session_id: randomUUID() } }],
    [
      "wrong assistant prompt",
      { assistant: { user_message_uuid: randomUUID() } },
    ],
    ["wrong terminal prompt", { result: { user_message_uuid: randomUUID() } }],
    ["missing assistant echo", { assistant: { user_message_uuid: undefined } }],
    ["missing terminal echo", { result: { user_message_uuid: undefined } }],
    [
      "conflicting assistant list",
      { assistant: { user_message_uuids: [randomUUID()] } },
    ],
    [
      "missing complete terminal list",
      { result: { user_message_uuids: undefined } },
    ],
    ["successful terminal", { result: { is_error: false } }],
    [
      "budget terminal",
      {
        result: {
          subtype: "error_max_budget_usd",
          errors: ["Budget exceeded"],
        },
      },
    ],
    ["pending native queue", { result: { queued_turn_count: 1 } }],
    ["missing result", { noResult: true }],
    ["blocking limit", { result: { terminal_reason: "blocking_limit" } }],
    [
      "different terminal error",
      { result: { api_error: "model_requires_usage_credits" } },
    ],
    [
      "ambiguous HTTP 429",
      { assistant: { api_error: undefined, api_error_status: 429 } },
    ],
    ["credits", { assistant: { api_error: "model_requires_usage_credits" } }],
    ["generic throttle", { assistant: { api_error: "rate_limited" } }],
    ["unmarked assistant", { assistant: { is_api_error_message: undefined } }],
    ["conflicting status", { result: { api_error_status: 401 } }],
    [
      "credit error code",
      { assistant: { api_error_code: "model_requires_usage_credits" } },
    ],
    ["non-subscription limit", { info: { rateLimitType: "overage" } }],
    [
      "overage disabled by cap",
      { info: { overageDisabledReason: "org_level_disabled_until" } },
    ],
    ["nested receipt", { result: { agent_id: "child" } }],
    ["paused daily cap", { info: { dailyCapPaused: true } }],
    ["warning", { info: { status: "allowed_warning" } }],
    ["organization", { info: { limitScope: "organization" } }],
    ["member spend cap", { info: { memberSpendLimit: 1 } }],
    ["overage", { info: { isUsingOverage: true } }],
    ["unknown window", { info: { rateLimitType: "unknown" } }],
    [
      "session-only rejection",
      {
        before: { type: "rate_limit_event", rate_limit_info: windowInfo },
        assistant: { api_error_params: undefined },
      },
    ],
    [
      "interleaved turn",
      {
        between: {
          type: "user",
          uuid: randomUUID(),
          message: { role: "user", content: "other" },
        },
      },
    ],
  ];
  it.each(negative)("keeps %s unclassified", async (_label, scenario) => {
    expect(await reply(driver, scenario)).not.toHaveProperty("nativeFailure");
  });
});

describe("issued UUID lifetime", () => {
  const prompt = {
    turnId: "round",
    content: [{ type: "text" as const, text: "test" }],
  };
  function issued() {
    const request = sessionRequest("sdk");
    const normalizer = createOmpEventNormalizer({
      tools: [],
      hostMcpServerName: "host",
      requestedModel: "claude",
    });
    const emit = vi.fn();
    const uuid = issuePrompt(normalizer, request, prompt, emit)!;
    const frames = packets(uuid);
    normalizer.normalize(frames.init);
    return { normalizer, emit, uuid, request, ...frames };
  }
  const round = hostRequest({ turn: "round", mode: "text", text: "test" });
  it("cannot classify before a verified initialization", () => {
    const normalizer = createOmpEventNormalizer({
      tools: [],
      hostMcpServerName: "host",
      requestedModel: "claude",
    });
    const uuid = issuePrompt(
      normalizer,
      sessionRequest("sdk"),
      prompt,
      vi.fn(),
    )!;
    const { assistant, result } = packets(uuid);
    expect(normalizer.normalize(assistant)).toContainEqual(
      expect.objectContaining({ type: "session_error" }),
    );
    expect(normalizer.normalize(result)[0].type).toBe("turn_end");
  });
  it("never reuses a prompt echo, even when the host reuses a turn ID", () => {
    const { normalizer, assistant, uuid, emit, request } = issued();
    const next = issuePrompt(normalizer, request, prompt, emit);
    expect(next).toBeDefined();
    expect(next).not.toBe(uuid);
    expect(normalizer.normalize(assistant)).toContainEqual(
      expect.objectContaining({ type: "session_error" }),
    );
  });
  it.each(["active-queue", "tool-boundary"] as const)(
    "discards the candidate before %s steering",
    (steering) => {
      const { normalizer, assistant, result, request, emit } = issued();
      normalizer.normalize(assistant);
      expect(
        issuePrompt(
          normalizer,
          request,
          { ...prompt, priority: "next", steering, commandId: randomUUID() },
          emit,
        ),
      ).toBeUndefined();
      expect(emit).toHaveBeenCalledOnce();
      expect(
        verifiedPlanLimit(
          emit.mock.calls[0][0].error,
          round,
          String(result.session_id),
        ),
      ).toBeUndefined();
      expect(normalizer.normalize(result)[0].type).toBe("turn_end");
    },
  );
  it("never substitutes a diagnostic reset for an absent request reset", () => {
    const { normalizer, assistant, result, init } = issued();
    assistant.api_error_params = {
      rate_limit_info: { ...windowInfo, resetsAt: undefined },
    };
    normalizer.normalize(assistant);
    normalizer.normalize({
      type: "rate_limit_event",
      uuid: randomUUID(),
      session_id: init.session_id,
      rate_limit_info: windowInfo,
    });
    const failure = normalizer
      .normalize(result)
      .find((event) => event.type === "turn_end");
    expect(
      verifiedPlanLimit(failure?.error, round, String(init.session_id)),
    ).toEqual({ kind: "plan_limit" });
    expect(
      verifiedPlanLimit(
        failure?.error,
        { ...round, roundId: "other" },
        String(init.session_id),
      ),
    ).toBeUndefined();
    expect(
      verifiedPlanLimit(failure?.error, round, randomUUID()),
    ).toBeUndefined();
    expect(
      verifiedPlanLimit(
        failure?.error,
        { ...round, signal: AbortSignal.abort() },
        String(init.session_id),
      ),
    ).toBeUndefined();
    expect(JSON.stringify(failure)).not.toContain("plan_limit");
  });
  it("cancels the pending decision and ignores a late result", () => {
    const { normalizer, assistant, result, emit } = issued();
    normalizer.normalize(assistant);
    normalizer.cancelPrompt!();
    expect(normalizer.normalize(result)[0].type).toBe("turn_end");
    expect(emit).not.toHaveBeenCalled();
  });
  it.each(["assistant", "result"] as const)(
    "rejects an exact last UUID from a merged %s",
    (name) => {
      const frames = issued();
      frames[name].user_message_uuids = [randomUUID(), frames.uuid];
      const events = [
        ...frames.normalizer.normalize(frames.assistant),
        ...frames.normalizer.normalize(frames.result),
      ];
      const error = events.find(
        (event) => event.type === "session_error",
      )?.error;
      expect(error?.subtype).toBe("rate_limit");
      expect(
        verifiedPlanLimit(error, round, String(frames.init.session_id)),
      ).toBeUndefined();
    },
  );
  it.each([
    { parent_tool_use_id: "tool" },
    { agent_id: "child" },
    { isReplay: true },
    { is_virtual: true },
  ])("excludes nested and historical frames %j", (extra) => {
    const { normalizer, assistant } = issued();
    expect(normalizer.normalize({ ...assistant, ...extra })).toContainEqual(
      expect.objectContaining({ type: "session_error" }),
    );
  });
});
