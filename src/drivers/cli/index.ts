import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ClaudeDriver,
  DriverFactoryOptions,
  DriverSessionRequest,
} from "../../contracts/index.js";
import { HOST_MCP_NAME as HOST_SERVER } from "../host-tool-prompt.js";
import { CliSession } from "./session.js";
import { createVersionCheck } from "../../version-policy.js";

export const MINIMUM_CLAUDE_VERSION = "2.1.285";
export const SUPPORTED_CLAUDE_RANGE = ">=2.1.285 <2.2.0";
const assertClaudeVersion = createVersionCheck(
  "Claude CLI",
  MINIMUM_CLAUDE_VERSION,
  "2.2.0",
);
const AUTH_OVERRIDES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
  "CLAUDE_CODE_API_KEY_HELPER",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

function environment(
  request: DriverSessionRequest,
  options: DriverFactoryOptions,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv =
    options.inheritEnvironment === false ? {} : { ...process.env };
  if (options.environment) {
    for (const [key, value] of Object.entries(options.environment)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
  if (request.auth.mode === "claude-login") {
    const conflicts = AUTH_OVERRIDES.filter((name) => env[name]);
    if (conflicts.length)
      throw new Error(
        `Claude login conflicts with inherited auth overrides: ${conflicts.join(", ")}`,
      );
  } else {
    for (const name of AUTH_OVERRIDES) delete env[name];
    if (!request.auth.apiKey)
      throw new Error("Explicit API-key mode requires a nonempty key");
    env.ANTHROPIC_API_KEY = request.auth.apiKey;
    if (request.auth.baseUrl) env.ANTHROPIC_BASE_URL = request.auth.baseUrl;
  }
  env.ENABLE_CLAUDEAI_MCP_SERVERS = "0";
  env.MCP_TIMEOUT = String(request.settings.toolResultTimeoutMs);
  env.MCP_TOOL_TIMEOUT = String(request.settings.toolResultTimeoutMs);
  if (request.settings.effort !== undefined)
    env.CLAUDE_CODE_EFFORT_LEVEL = request.settings.effort;
  // Claude 2.1.280 otherwise truncates native MCP instructions at 2048 characters.
  env.CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH = String(
    Math.max(2048, ...request.tools.map((tool) => tool.description.length)),
  );
  if (request.settings.maxOutputTokens !== undefined)
    env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(
      request.settings.maxOutputTokens,
    );
  return env;
}
function preflight(
  executable: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeout: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      ["--version"],
      { cwd, env, timeout, maxBuffer: 16384 },
      (error, stdout) => {
        if (error) {
          reject(
            new Error(
              `Claude executable preflight failed (${error.code ?? "spawn"})`,
            ),
          );
          return;
        }
        try {
          // Official --version is a stable triplet with an optional parenthesized
          // product label. Anchor the whole output so banners/extra lines fail.
          const match = /^(\d+\.\d+\.\d+)(?:[ \t]+\([^()\r\n]+\))?$/.exec(
            stdout.trim(),
          );
          assertClaudeVersion(match?.[1] ?? "", env);
        } catch (error) {
          reject(error);
          return;
        }
        resolve();
      },
    );
  });
}

/** Current-only CLI transport. Composition must inject the shared event normalizer. */
export function createCliDriver(
  options: DriverFactoryOptions = {},
): ClaudeDriver {
  return {
    kind: "cli",
    capabilities: {
      contractVersion: 1,
      driver: "cli",
      toolCorrelation: "claude-tool-use-meta",
      residentSessions: true,
      persistedResume: false,
      structuredToolResults: true,
      images: true,
      steering: "active-queue",
      interactions: ["permission", "elicitation", "tool-use"],
      supportedDialogKinds: [],
      forwardSubagentText: true,
    },
    async openSession(request) {
      if (!options.normalizerFactory)
        throw new Error("CLI driver requires normalizerFactory");
      if (process.platform === "win32")
        throw new Error("CLI host-tool IPC isn't supported on Windows");
      if (
        request.resume.mode === "resume" ||
        request.resume.mode === "resident"
      )
        throw new Error(
          "openSession requires a fresh/replay plan; retain the existing resident session for continuation",
        );
      if (
        !(request.settings.toolResultTimeoutMs > 0) ||
        !Number.isFinite(request.settings.toolResultTimeoutMs) ||
        request.settings.toolResultTimeoutMs > 2147483647
      )
        throw new Error("toolResultTimeoutMs must be positive and finite");

      if (
        request.settings.maxOutputTokens !== undefined &&
        (!Number.isSafeInteger(request.settings.maxOutputTokens) ||
          request.settings.maxOutputTokens <= 0)
      )
        throw new Error("maxOutputTokens must be a positive integer");
      if (
        request.settings.maxTurns !== undefined &&
        (!Number.isSafeInteger(request.settings.maxTurns) ||
          request.settings.maxTurns <= 0)
      )
        throw new Error("maxTurns must be a positive integer");
      if (
        request.settings.maxBudgetUsd !== undefined &&
        (!Number.isFinite(request.settings.maxBudgetUsd) ||
          request.settings.maxBudgetUsd < 0)
      )
        throw new Error("maxBudgetUsd must be finite and nonnegative");
      const names = new Set<string>();
      for (const tool of request.tools) {
        if (tool.inputSchema.type !== "object")
          throw new Error(
            `${tool.name}: MCP input schema must have type object`,
          );
        if (names.has(tool.name))
          throw new Error(`Duplicate host tool name: ${tool.name}`);
        names.add(tool.name);
      }
      if (
        request.settings.userMcpServers.some(
          (server) => server.name === HOST_SERVER,
        )
      )
        throw new Error(`User MCP server collides with ${HOST_SERVER}`);
      const env = environment(request, options);
      const executable = options.executable ?? "claude";
      const shutdown = options.shutdownTimeoutMs ?? 2000;
      if (
        !Number.isFinite(shutdown) ||
        shutdown < 0 ||
        shutdown > 2147483647 / 5
      )
        throw new Error(
          "shutdownTimeoutMs must be a bounded nonnegative duration",
        );
      await preflight(
        executable,
        request.identity.cwd,
        env,
        Math.max(1000, shutdown),
      );
      const directory = await mkdtemp(join(tmpdir(), "pcc-cli-"));
      await chmod(directory, 0o700);
      try {
        return await CliSession.open(
          request,
          options,
          executable,
          env,
          directory,
          shutdown,
        );
      } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
      }
    },
  };
}
