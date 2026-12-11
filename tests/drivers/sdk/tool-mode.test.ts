import { afterEach, describe, expect, it } from "vitest";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type {
  ClaudeDriverSession,
  DriverSessionRequest,
  RuntimeSettings,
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

async function sdkOptions(
  settings: Partial<RuntimeSettings>,
): Promise<Options> {
  const output = new AsyncQueue<unknown>();
  let options: Options | undefined;
  const query: SdkQueryFactory = (params) => {
    options = params.options;
    void (async () => {
      for await (const _prompt of params.prompt);
    })();
    return {
      [Symbol.asyncIterator]: () => output[Symbol.asyncIterator](),
      interrupt: async () => undefined,
      close: () => output.end(),
    };
  };
  const request: DriverSessionRequest = {
    identity: {
      sessionId: "host-mode",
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
    tools: [],
    settings: {
      toolResultTimeoutMs: 1000,
      claudeTools: ["Read"],
      userMcpServers: [],
      ...settings,
    },
    auth: { mode: "claude-login" },
  };
  const session = await createSdkDriver({
    query,
    environment: {
      ANTHROPIC_API_KEY: undefined,
      ANTHROPIC_AUTH_TOKEN: undefined,
      ANTHROPIC_BASE_URL: undefined,
      CLAUDE_CODE_OAUTH_TOKEN: undefined,
      CLAUDE_CODE_USE_BEDROCK: undefined,
      CLAUDE_CODE_USE_VERTEX: undefined,
      CLAUDE_CONFIG_DIR: "/tmp/offline-login-selection",
    },
    executable: "/tmp/official-claude",
    normalizerFactory: () => ({
      normalize: (message) => [message as UnsequencedClaudeDriverEvent],
    }),
    shutdownTimeoutMs: 30,
  }).openSession(request);
  sessions.push(session);
  await session.submitPrompt({
    turnId: "t1",
    content: [{ type: "text", text: "go" }],
  });
  if (!options) throw new Error("SDK query was not started");
  return options;
}

describe("SDK read-only turns", () => {
  it("uses Claude Code's plan permission mode for a read-only turn", async () => {
    expect((await sdkOptions({ toolMode: "read-only" })).permissionMode).toBe(
      "plan",
    );
  });

  it("sets no permission mode otherwise, as before", async () => {
    expect((await sdkOptions({})).permissionMode).toBeUndefined();
    expect(
      (await sdkOptions({ toolMode: "full" })).permissionMode,
    ).toBeUndefined();
  });
});
