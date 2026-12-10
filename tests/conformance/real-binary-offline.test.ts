import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ClaudeDriverEvent,
  ClaudeRoundEvent,
  DriverKind,
  HostRoundRequest,
  HostToolResult,
  ToolDefinition,
  TranscriptMessage,
} from "../../src/contracts/index.js";
import {
  createClaudeEventNormalizer,
  createClaudeRuntime,
} from "../../src/core/index.js";
import { createCliDriver } from "../../src/drivers/cli/index.js";
import { createSdkDriver } from "../../src/drivers/sdk/index.js";
import {
  startFakeAnthropicServer,
  type FakeAnthropicServer,
} from "../support/fake-anthropic-server.js";

const execFileAsync = promisify(execFile);
const DUMMY_API_KEY = "offline-dummy-api-key";
const TEST_MODEL = "claude-sonnet-4-6";

function resolveRealClaudeExecutable(): string | undefined {
  if (process.env.PCC_REAL_CLAUDE_EXECUTABLE) {
    return process.env.PCC_REAL_CLAUDE_EXECUTABLE;
  }
  if (process.platform === "win32") return undefined;
  const require = createRequire(import.meta.url);
  const candidates = [
    `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`,
  ];
  if (process.platform === "linux") {
    candidates.push(
      `@anthropic-ai/claude-agent-sdk-linux-${process.arch}-musl/claude`,
    );
  }
  for (const specifier of candidates) {
    try {
      return require.resolve(specifier);
    } catch {
      // Optional platform package not present for this platform.
    }
  }
  return undefined;
}

const realExecutable = resolveRealClaudeExecutable();

const ECHO_TOOL: ToolDefinition = {
  name: "echo",
  owner: "host",
  description: "Echo a string value back from the host.",
  inputSchema: {
    type: "object",
    properties: { value: { type: "string" } },
    required: ["value"],
    additionalProperties: false,
  },
};

function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function createIsolatedEnvironment(root: string): Promise<{
  cwd: string;
  env: Record<string, string | undefined>;
}> {
  const cwd = join(root, "cwd");
  const home = join(root, "home");
  const configDir = join(root, "claude-config");
  const xdgConfig = join(root, "xdg-config");
  const xdgCache = join(root, "xdg-cache");
  const xdgState = join(root, "xdg-state");
  const isolatedTmp = join(root, "tmp");
  await Promise.all(
    [cwd, home, configDir, xdgConfig, xdgCache, xdgState, isolatedTmp].map(
      (dir) => mkdir(dir, { recursive: true, mode: 0o700 }),
    ),
  );
  return {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_CACHE_HOME: xdgCache,
      XDG_STATE_HOME: xdgState,
      TMPDIR: isolatedTmp,
      CLAUDE_CONFIG_DIR: configDir,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
      ANTHROPIC_API_KEY: undefined,
      ANTHROPIC_AUTH_TOKEN: undefined,
      ANTHROPIC_BASE_URL: undefined,
      CLAUDE_CODE_OAUTH_TOKEN: undefined,
      CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: undefined,
      CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: undefined,
      CLAUDE_CODE_API_KEY_HELPER: undefined,
      CLAUDE_CODE_USE_BEDROCK: undefined,
      CLAUDE_CODE_USE_VERTEX: undefined,
      CLAUDE_CODE_USE_FOUNDRY: undefined,
      CLAUDECODE: undefined,
      CLAUDE_CODE_ENTRYPOINT: undefined,
      HTTP_PROXY: undefined,
      HTTPS_PROXY: undefined,
      ALL_PROXY: undefined,
      http_proxy: undefined,
      https_proxy: undefined,
      all_proxy: undefined,
      NO_PROXY: "127.0.0.1,localhost",
    },
  };
}

describe.skipIf(!realExecutable || process.platform === "win32")(
  "real Claude Code binary against local fake Anthropic endpoint",
  () => {
    const cleanups: (() => Promise<void>)[] = [];

    afterEach(async () => {
      for (const dispose of cleanups.splice(0).reverse()) {
        await dispose();
      }
    });

    it("reports a valid stable Claude Code --version in an isolated environment", async () => {
      const root = await mkdtemp(join(tmpdir(), "pcc-real-ver-"));
      await chmod(root, 0o700);
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const { cwd, env } = await createIsolatedEnvironment(root);
      const { stdout } = await execFileAsync(realExecutable!, ["--version"], {
        cwd,
        env,
        timeout: 15_000,
      });
      expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+(?:[ \t]+\([^()\r\n]+\))?$/);
    });

    describe.each<DriverKind>(["cli", "sdk"])("%s transport", (driverKind) => {
      async function setup(): Promise<{
        cwd: string;
        server: FakeAnthropicServer;
        runtime: ReturnType<typeof createClaudeRuntime>;
        expectedVersion: string;
      }> {
        const root = await mkdtemp(join(tmpdir(), `pcc-real-${driverKind}-`));
        await chmod(root, 0o700);
        cleanups.push(() => rm(root, { recursive: true, force: true }));
        const { cwd, env } = await createIsolatedEnvironment(root);
        const { stdout } = await execFileAsync(realExecutable!, ["--version"], {
          cwd,
          env,
          timeout: 15_000,
        });
        const expectedVersion = /^(\d+\.\d+\.\d+)/.exec(stdout.trim())![1];
        const server = await startFakeAnthropicServer();
        cleanups.push(() => server.close());

        const driverOptions = {
          executable: realExecutable!,
          normalizerFactory: createClaudeEventNormalizer,
          environment: env,
          shutdownTimeoutMs: 1_000,
        };
        const driver =
          driverKind === "cli"
            ? createCliDriver(driverOptions)
            : createSdkDriver(driverOptions);
        const runtime = createClaudeRuntime({ driver });
        cleanups.push(() => runtime.closeAll());
        return { cwd, server, runtime, expectedVersion };
      }

      function baseRequest(
        cwd: string,
        serverUrl: string,
        sessionId: string,
        roundId: string,
        transcript: readonly TranscriptMessage[],
        input: HostRoundRequest["input"],
        signal?: AbortSignal,
      ): HostRoundRequest {
        return {
          roundId,
          session: { sessionId, branchId: "main", historyRevision: "1" },
          cwd,
          model: TEST_MODEL,
          systemPrompt: "You are in an offline conformance test.",
          tools: [ECHO_TOOL],
          transcript,
          input,
          settings: {
            toolResultTimeoutMs: 15_000,
            claudeTools: [],
            userMcpServers: [],
            settingSources: [],
          },
          auth: {
            mode: "api-key",
            apiKey: DUMMY_API_KEY,
            baseUrl: serverUrl,
          },
          signal,
        };
      }

      it("completes handshake, streamed text with usage, and a resident host tool call round trip", async () => {
        const { cwd, server, runtime, expectedVersion } = await setup();

        // Turn 1: handshake + streamed text + usage fields
        const turn1User: TranscriptMessage = {
          role: "user",
          content: [{ type: "text", text: "offline-text-turn" }],
        };
        const turn1DriverEvents: ClaudeDriverEvent[] = [];
        let turn1End:
          | Extract<ClaudeRoundEvent, { type: "round_end" }>
          | undefined;
        for await (const event of runtime.streamRound(
          baseRequest(cwd, server.url, "sess-1", "round-1", [turn1User], {
            kind: "prompt",
            content: turn1User.content,
          }),
        )) {
          if (event.type === "driver_event")
            turn1DriverEvents.push(event.event);
          else turn1End = event;
        }

        const initialized = turn1DriverEvents.find(
          (event) => event.type === "initialized",
        );
        expect(initialized).toBeDefined();
        expect(initialized?.runtimeVersion).toBe(expectedVersion);
        expect(initialized?.claudeSessionId).toBeTruthy();
        expect(initialized?.mcpServers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: "host", status: "connected" }),
          ]),
        );

        const textDeltas = turn1DriverEvents
          .filter(
            (event) =>
              event.type === "content_delta" && event.delta.kind === "text",
          )
          .map((event) =>
            event.type === "content_delta" && event.delta.kind === "text"
              ? event.delta.text
              : "",
          )
          .join("");
        expect(textDeltas).toBe("Hello from offline fake Anthropic!");

        const turnEnd = turn1DriverEvents.find(
          (event) => event.type === "turn_end",
        );
        expect(turnEnd).toMatchObject({
          type: "turn_end",
          status: "success",
          isError: false,
          usage: {
            inputTokens: 120,
            outputTokens: 17,
            cacheReadTokens: 30,
            cacheWriteTokens: 45,
          },
        });
        expect(turnEnd?.usage?.modelUsage).toBeDefined();
        if (compareVersions(expectedVersion, "2.1.311") >= 0) {
          const perModel = Object.values(turnEnd!.usage!.modelUsage!)[0] as
            | Record<string, unknown>
            | undefined;
          expect(perModel).toMatchObject({
            cacheCreationEphemeral5mInputTokens: 25,
            cacheCreationEphemeral1hInputTokens: 20,
          });
        }

        expect(turn1End).toMatchObject({
          type: "round_end",
          reason: "stop",
          content: [
            { type: "text", text: "Hello from offline fake Anthropic!" },
          ],
          usage: {
            inputTokens: 120,
            outputTokens: 17,
            cacheReadTokens: 30,
            cacheWriteTokens: 45,
          },
        });

        expect(server.requests[0]?.apiKey).toBe(DUMMY_API_KEY);
        const advertisedTools = (
          (server.requests[0]?.body.tools as Array<{ name?: string }>) ?? []
        ).map((tool) => tool.name);
        expect(advertisedTools).toContain("mcp__host__echo");

        // Turn 2 (resident session): host tool call round trip
        const turn1Assistant: TranscriptMessage = {
          role: "assistant",
          content: turn1End!.content,
          stopReason: "stop",
        };
        const turn2User: TranscriptMessage = {
          role: "user",
          content: [{ type: "text", text: "offline-tool-turn" }],
        };
        const turn2DriverEvents: ClaudeDriverEvent[] = [];
        let turn2ToolEnd:
          | Extract<ClaudeRoundEvent, { type: "round_end" }>
          | undefined;
        for await (const event of runtime.streamRound(
          baseRequest(
            cwd,
            server.url,
            "sess-1",
            "round-2a",
            [turn1User, turn1Assistant, turn2User],
            { kind: "prompt", content: turn2User.content },
          ),
        )) {
          if (event.type === "driver_event")
            turn2DriverEvents.push(event.event);
          else turn2ToolEnd = event;
        }

        expect(turn2DriverEvents).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: "host_tool_request",
              call: {
                type: "tool_call",
                id: "toolu_offline_real_1",
                name: "echo",
                arguments: { value: "ping-from-claude" },
              },
            }),
          ]),
        );
        expect(turn2ToolEnd).toMatchObject({
          type: "round_end",
          reason: "toolUse",
          pendingToolCallIds: ["toolu_offline_real_1"],
        });

        // Deliver host tool result to the parked resident session
        const toolAssistant: TranscriptMessage = {
          role: "assistant",
          content: turn2ToolEnd!.content,
          stopReason: "toolUse",
        };
        const toolResult: HostToolResult = {
          toolCallId: "toolu_offline_real_1",
          toolName: "echo",
          content: [{ type: "text", text: "pong-from-host" }],
          isError: false,
        };
        const toolResultTranscript: TranscriptMessage = {
          role: "tool_result",
          ...toolResult,
        };
        let turn2FinalEnd:
          | Extract<ClaudeRoundEvent, { type: "round_end" }>
          | undefined;
        for await (const event of runtime.streamRound(
          baseRequest(
            cwd,
            server.url,
            "sess-1",
            "round-2b",
            [
              turn1User,
              turn1Assistant,
              turn2User,
              toolAssistant,
              toolResultTranscript,
            ],
            { kind: "tool-results", results: [toolResult] },
          ),
        )) {
          if (event.type === "round_end") turn2FinalEnd = event;
        }

        expect(turn2FinalEnd).toMatchObject({
          type: "round_end",
          reason: "stop",
          content: [
            { type: "text", text: "Host tool answered: pong-from-host" },
          ],
          usage: {
            inputTokens: 150,
            outputTokens: 19,
            cacheReadTokens: 60,
            cacheWriteTokens: 40,
          },
        });
      }, 60_000);

      it("aborts an in-flight streaming turn cleanly", async () => {
        const { cwd, server, runtime } = await setup();
        const controller = new AbortController();
        const userMessage: TranscriptMessage = {
          role: "user",
          content: [{ type: "text", text: "offline-abort-turn" }],
        };
        let sawPartial = false;
        let terminal:
          | Extract<ClaudeRoundEvent, { type: "round_end" }>
          | undefined;
        for await (const event of runtime.streamRound(
          baseRequest(
            cwd,
            server.url,
            "sess-abort",
            "round-abort",
            [userMessage],
            { kind: "prompt", content: userMessage.content },
            controller.signal,
          ),
        )) {
          if (
            event.type === "driver_event" &&
            event.event.type === "content_delta" &&
            event.event.delta.kind === "text" &&
            event.event.delta.text.includes("Streaming partial")
          ) {
            sawPartial = true;
            controller.abort();
          } else if (event.type === "round_end") {
            terminal = event;
          }
        }

        expect(sawPartial).toBe(true);
        expect(terminal).toMatchObject({
          type: "round_end",
          reason: "aborted",
        });
        await runtime.closeAll();
        await expect
          .poll(() => server.abortedStreams, { timeout: 2_000 })
          .toBeGreaterThanOrEqual(1);
      }, 60_000);

      if (driverKind === "sdk") {
        it("starts with an external executable and a trivial stdio user MCP server", async () => {
          const { cwd, server, runtime, expectedVersion } = await setup();
          const trivialStdioServer = `
              const rl = require("node:readline").createInterface({ input: process.stdin });
              rl.on("line", (line) => {
                const msg = JSON.parse(line);
                if (msg.method === "initialize") {
                  process.stdout.write(JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      protocolVersion: msg.params?.protocolVersion ?? "2024-11-05",
                      capabilities: { tools: {} },
                      serverInfo: { name: "trivial", version: "1.0.0" },
                    },
                  }) + "\\n");
                } else if (msg.method === "tools/list") {
                  process.stdout.write(JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: { tools: [] },
                  }) + "\\n");
                }
              });
            `;
          const userMessage: TranscriptMessage = {
            role: "user",
            content: [{ type: "text", text: "offline-text-turn" }],
          };
          const requestWithUserMcp = baseRequest(
            cwd,
            server.url,
            "sess-user-mcp",
            "round-user-mcp",
            [userMessage],
            { kind: "prompt", content: userMessage.content },
          );
          requestWithUserMcp.settings.userMcpServers = [
            {
              name: "trivial",
              config: {
                type: "stdio",
                command: process.execPath,
                args: ["-e", trivialStdioServer],
              },
            },
          ];
          const driverEvents: ClaudeDriverEvent[] = [];
          let terminal:
            | Extract<ClaudeRoundEvent, { type: "round_end" }>
            | undefined;
          for await (const event of runtime.streamRound(requestWithUserMcp)) {
            if (event.type === "driver_event") driverEvents.push(event.event);
            else terminal = event;
          }
          const initialized = driverEvents.find(
            (event) => event.type === "initialized",
          );
          expect(initialized?.runtimeVersion).toBe(expectedVersion);
          expect(initialized?.mcpServers).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ name: "host", status: "connected" }),
              expect.objectContaining({
                name: "trivial",
                status: "connected",
              }),
            ]),
          );
          expect(terminal).toMatchObject({
            type: "round_end",
            reason: "stop",
            content: [
              { type: "text", text: "Hello from offline fake Anthropic!" },
            ],
          });
        }, 60_000);
      }
    });

    it.skipIf(Boolean(process.env.PCC_REAL_CLAUDE_EXECUTABLE))(
      "sdk transport resolves its default bundled 2.1.341 runtime when executable is omitted",
      async () => {
        const root = await mkdtemp(join(tmpdir(), "pcc-real-sdk-bundled-"));
        await chmod(root, 0o700);
        cleanups.push(() => rm(root, { recursive: true, force: true }));
        const { cwd, env } = await createIsolatedEnvironment(root);
        const server = await startFakeAnthropicServer();
        cleanups.push(() => server.close());

        const runtime = createClaudeRuntime({
          driver: createSdkDriver({
            normalizerFactory: createClaudeEventNormalizer,
            environment: env,
            shutdownTimeoutMs: 1_000,
          }),
        });
        cleanups.push(() => runtime.closeAll());

        const userMessage: TranscriptMessage = {
          role: "user",
          content: [{ type: "text", text: "offline-text-turn" }],
        };
        const driverEvents: ClaudeDriverEvent[] = [];
        let terminal:
          | Extract<ClaudeRoundEvent, { type: "round_end" }>
          | undefined;
        for await (const event of runtime.streamRound({
          roundId: "round-bundled",
          session: {
            sessionId: "sess-bundled",
            branchId: "main",
            historyRevision: "1",
          },
          cwd,
          model: TEST_MODEL,
          systemPrompt: "You are in an offline conformance test.",
          tools: [ECHO_TOOL],
          transcript: [userMessage],
          input: { kind: "prompt", content: userMessage.content },
          settings: {
            toolResultTimeoutMs: 15_000,
            claudeTools: [],
            userMcpServers: [],
            settingSources: [],
          },
          auth: {
            mode: "api-key",
            apiKey: DUMMY_API_KEY,
            baseUrl: server.url,
          },
        })) {
          if (event.type === "driver_event") driverEvents.push(event.event);
          else terminal = event;
        }

        const initialized = driverEvents.find(
          (event) => event.type === "initialized",
        );
        expect(initialized?.runtimeVersion).toBe("2.1.341");
        expect(terminal).toMatchObject({
          type: "round_end",
          reason: "stop",
          content: [
            { type: "text", text: "Hello from offline fake Anthropic!" },
          ],
          usage: {
            inputTokens: 120,
            outputTokens: 17,
            cacheReadTokens: 30,
            cacheWriteTokens: 45,
          },
        });
      },
      60_000,
    );
  },
);
