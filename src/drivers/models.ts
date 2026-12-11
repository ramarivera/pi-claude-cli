import { spawn } from "node:child_process";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type {
  AuthConfig,
  DriverKind,
  Effort,
  ProcessSpawner,
  RuntimeSettings,
  SpawnedProcessHandle,
} from "../contracts/index.js";
import { sdkEnvironment } from "./sdk/auth.js";
import type { SdkModule } from "./sdk/index.js";

/** One model the installed Claude Code offers to the given credentials. */
export interface ClaudeModel {
  /** What a session passes as its model: an alias such as `opus`, or a full id. */
  id: string;
  /** The full model id an alias currently resolves to, when Claude Code reports it. */
  resolvedModel?: string;
  displayName: string;
  description?: string;
  /** Empty when the model doesn't take an effort level. */
  effortLevels: readonly Effort[];
}

export interface ListClaudeModelsOptions {
  /** Same credentials a session would use; the list depends on the account. */
  auth: AuthConfig;
  /** Transport that starts Claude Code. Default `sdk`. */
  driver?: DriverKind;
  executable?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  /** When false, Claude Code gets only `environment`. Default true. */
  inheritEnvironment?: boolean;
  cwd?: string;
  /** Settings Claude Code may read (an `availableModels` there narrows the list). Default none, as in sessions. */
  settingSources?: RuntimeSettings["settingSources"];
  spawnProcess?: ProcessSpawner;
  signal?: AbortSignal;
  /** Default 15 s. */
  timeoutMs?: number;
  /** Test seam for the sdk transport. */
  loadSdk?: () => Promise<Pick<SdkModule, "query">>;
}

const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Claude Code's model rows, checked and reduced to the fields a host uses. */
export function claudeModels(rows: unknown): ClaudeModel[] {
  if (!Array.isArray(rows))
    throw new Error("Claude Code returned no model list");
  return rows.map((row: unknown) => {
    const value = row as Record<string, unknown> | null;
    const id = text(value?.value);
    if (!value || !id)
      throw new Error("Claude Code returned a model without an id");
    const levels = Array.isArray(value.supportedEffortLevels)
      ? value.supportedEffortLevels
      : [];
    const resolvedModel = text(value.resolvedModel);
    const description = text(value.description);
    return {
      id,
      ...(resolvedModel ? { resolvedModel } : {}),
      displayName: text(value.displayName) ?? id,
      ...(description ? { description } : {}),
      effortLevels:
        value.supportsEffort === true
          ? EFFORTS.filter((effort) => levels.includes(effort))
          : [],
    };
  });
}

/**
 * Lists the models the installed Claude Code offers, without sending a
 * prompt: Claude Code starts, answers its `initialize` control request, and
 * is closed. No model call is made.
 */
export async function listClaudeModels(
  options: ListClaudeModelsOptions,
): Promise<ClaudeModel[]> {
  const timeout = options.timeoutMs ?? 15_000;
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 2147483647)
    throw new Error("timeoutMs must be a positive bounded duration");
  options.signal?.throwIfAborted();
  const env = sdkEnvironment(
    options.auth,
    options.environment,
    options.inheritEnvironment,
  );
  env.ENABLE_CLAUDEAI_MCP_SERVERS = "0";
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(
    () =>
      controller.abort(new Error("Claude Code didn't list its models in time")),
    timeout,
  );
  try {
    const rows =
      (options.driver ?? "sdk") === "cli"
        ? await cliModels(options, env, controller.signal)
        : await sdkModels(options, env, controller.signal);
    return claudeModels(rows);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
    controller.abort();
  }
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const fail = () =>
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("Model listing aborted"),
      );
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}

async function sdkModels(
  options: ListClaudeModelsOptions,
  env: Record<string, string | undefined>,
  signal: AbortSignal,
): Promise<unknown> {
  const { query } = await (
    options.loadSdk ?? (() => import("@anthropic-ai/claude-agent-sdk"))
  )();
  const abortController = new AbortController();
  signal.addEventListener("abort", () => abortController.abort(), {
    once: true,
  });
  // Input that never yields a prompt and ends when the listing does.
  const noPrompt = (): AsyncIterable<never> => ({
    [Symbol.asyncIterator]: () => ({
      next: () =>
        new Promise<IteratorResult<never>>((resolve) =>
          abortController.signal.addEventListener(
            "abort",
            () => resolve({ done: true, value: undefined }),
            { once: true },
          ),
        ),
    }),
  });
  const sdkOptions: Options = {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.executable
      ? { pathToClaudeCodeExecutable: options.executable }
      : {}),
    ...(options.spawnProcess
      ? {
          spawnClaudeCodeProcess: (spawnOptions) =>
            options.spawnProcess!(spawnOptions),
        }
      : {}),
    env,
    abortController,
    tools: [],
    settingSources: [...(options.settingSources ?? [])],
    strictMcpConfig: true,
    mcpServers: {},
    persistSession: false,
  };
  const session = query({
    prompt: noPrompt(),
    options: sdkOptions,
  }) as ReturnType<SdkModule["query"]> & {
    supportedModels(): Promise<unknown>;
  };
  try {
    return await Promise.race([session.supportedModels(), aborted(signal)]);
  } finally {
    abortController.abort();
    session.close();
  }
}

async function cliModels(
  options: ListClaudeModelsOptions,
  env: Record<string, string | undefined>,
  signal: AbortSignal,
): Promise<unknown> {
  const command = options.executable ?? "claude";
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--tools",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--setting-sources",
    (options.settingSources ?? []).join(","),
    "--no-session-persistence",
  ];
  const cwd = options.cwd ?? process.cwd();
  const child: SpawnedProcessHandle = options.spawnProcess
    ? options.spawnProcess({ command, args, cwd, env, signal })
    : spawn(command, args, { cwd, env, stdio: "pipe" });
  // A Claude Code that exits early fails the listing through its exit, not EPIPE.
  child.stdin.on("error", () => undefined);
  let ended = false;
  const exited = new Promise<string>((resolve) => {
    child.once("exit", (code, exitSignal) => {
      ended = true;
      resolve(
        `Claude Code exited (${exitSignal ?? code ?? "unknown"}) before listing its models`,
      );
    });
  });
  const failed = new Promise<never>((_, reject) =>
    child.on("error", (error) => {
      // A host spawner that forwards the listing's signal reports the abort
      // as an error; the abort itself supplies the reason, and the process
      // may still be running.
      if (error.name === "AbortError") return;
      if (child.pid === undefined) ended = true;
      reject(new Error(`Claude Code failed to start: ${error.message}`));
    }),
  );
  let buffered = "";
  const answer = new Promise<unknown>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      if (buffered.length > 4 * 1024 * 1024) {
        reject(new Error("Claude Code's initialize answer is too large"));
        return;
      }
      let newline: number;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (!line) continue;
        let packet: Record<string, unknown>;
        try {
          packet = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const response = packet.response as Record<string, unknown> | undefined;
        if (
          packet.type !== "control_response" ||
          response?.request_id !== "list-models"
        )
          continue;
        if (response.subtype !== "success") {
          reject(
            new Error(
              `Claude Code refused initialize: ${text(response.error) ?? "no reason given"}`,
            ),
          );
          return;
        }
        resolve(
          (response.response as Record<string, unknown> | undefined)?.models,
        );
        return;
      }
    });
  });
  try {
    child.stdin.write(
      `${JSON.stringify({
        type: "control_request",
        request_id: "list-models",
        request: { subtype: "initialize", hooks: {} },
      })}\n`,
    );
    return await Promise.race([
      answer,
      failed,
      exited.then((reason) => Promise.reject(new Error(reason))),
      aborted(signal),
    ]);
  } finally {
    child.stdin.end();
    if (!ended) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const closed = await Promise.race([
        exited.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), 2000);
        }),
      ]);
      clearTimeout(timer);
      if (!closed) {
        child.kill("SIGKILL");
        await Promise.race([
          exited,
          new Promise((resolve) => {
            timer = setTimeout(resolve, 1000);
          }),
        ]);
        clearTimeout(timer);
      }
    }
  }
}
