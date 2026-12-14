import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  DriverPrompt,
  DriverSessionRequest,
  JsonObject,
  SpawnedProcessHandle,
} from "../../contracts/index.js";
import type { ControlChannel } from "./controls.js";
import {
  HOST_MCP_NAME as HOST_SERVER,
  hostToolSystemPrompt,
} from "../host-tool-prompt.js";
import { NATIVE_TOOL_GATE_CALLBACK } from "../native-tool-gate.js";
export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function prepareLaunch(
  request: DriverSessionRequest,
  directory: string,
  socketPath: string,
) {
  const toolFile = join(directory, "tools.json");
  const promptFile = join(directory, "system.txt");
  const mcpFile = join(directory, "mcp.json");
  const tools = request.tools.map(({ owner: _owner, ...tool }) => tool);
  const mcpServers: JsonObject = {
    [HOST_SERVER]: {
      type: "stdio",
      command: process.execPath,
      // Compiled Bun applications need this per-child switch to execute JS.
      ...(process.versions.bun ? { env: { BUN_BE_BUN: "1" } } : {}),
      args: [
        fileURLToPath(new URL("./host-mcp.mjs", import.meta.url)),
        toolFile,
      ],
    },
  };
  for (const server of request.settings.userMcpServers)
    mcpServers[server.name] = JSON.parse(
      JSON.stringify(server.config),
    ) as JsonObject;
  const promptText = hostToolSystemPrompt(request);
  const appendPreset = request.settings.systemPromptMode === "append-preset";
  const writes: Promise<void>[] = [
    writeFile(
      toolFile,
      JSON.stringify({ name: HOST_SERVER, socket: socketPath, tools }),
      { mode: 0o600 },
    ),
    writeFile(mcpFile, JSON.stringify({ mcpServers }), { mode: 0o600 }),
  ];
  if (!appendPreset || promptText.length > 0)
    writes.push(writeFile(promptFile, promptText, { mode: 0o600 }));
  await Promise.all(writes);
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--permission-prompt-tool",
    "stdio",
    ...(appendPreset
      ? promptText.length > 0
        ? ["--append-system-prompt-file", promptFile]
        : []
      : ["--system-prompt-file", promptFile]),
    "--model",
    request.model,
    "--tools",
    request.settings.claudeTools.join(","),
    "--strict-mcp-config",
    "--mcp-config",
    mcpFile,
    "--setting-sources",
    (request.settings.settingSources ?? []).join(","),
    "--no-session-persistence",
    ...(request.settings.toolMode === "read-only"
      ? ["--permission-mode", "plan"]
      : []),
  ];
  if (request.settings.effort) args.push("--effort", request.settings.effort);
  if (request.settings.forwardSubagentText)
    args.push("--forward-subagent-text");
  if (request.settings.maxTurns !== undefined)
    args.push("--max-turns", String(request.settings.maxTurns));
  if (request.settings.maxBudgetUsd !== undefined)
    args.push("--max-budget-usd", String(request.settings.maxBudgetUsd));

  return args;
}
export async function initialize(
  request: DriverSessionRequest,
  controls: ControlChannel,
  child: SpawnedProcessHandle,
  customSpawn: boolean,
  shutdown: number,
  spawnError: () => Error | undefined,
) {
  const init = controls.request(
    {
      subtype: "initialize",
      hooks:
        request.settings.nativeToolGate ||
        request.settings.nativeToolCalls === "host"
          ? {
              PreToolUse: [{ hookCallbackIds: [NATIVE_TOOL_GATE_CALLBACK] }],
            }
          : {},
      supportedDialogKinds: [],
      forwardSubagentText: request.settings.forwardSubagentText ?? false,
    },
    Math.max(1000, shutdown * 5),
  );
  const initialized = customSpawn
    ? await new Promise<Record<string, unknown>>((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        child.once("error", onError);
        init.then(
          (value) => {
            child.off("error", onError);
            resolve(value);
          },
          (error) => {
            child.off("error", onError);
            reject(spawnError() ?? error);
          },
        );
      })
    : await init;
  if (request.settings.effort) {
    const models = initialized.models;
    const model = Array.isArray(models)
      ? models.find(
          (row) =>
            record(row) &&
            (row.value === request.model ||
              row.resolvedModel === request.model),
        )
      : undefined;
    if (
      !record(model) ||
      model.supportsEffort !== true ||
      !Array.isArray(model.supportedEffortLevels) ||
      !model.supportedEffortLevels.includes(request.settings.effort)
    )
      throw new Error(
        `Unsupported effort ${request.settings.effort} for exact Claude model ${request.model}`,
      );
  }
}

export function promptContent(
  request: DriverSessionRequest,
  prompt: DriverPrompt,
  replayed: boolean,
) {
  const wire = (
    block: import("../../contracts/index.js").UserContent,
  ): unknown =>
    block.type === "image"
      ? {
          type: "image",
          source: {
            type: "base64",
            media_type: block.mimeType,
            data: block.data,
          },
        }
      : block;
  const content: unknown[] = prompt.content.map(wire);
  if (!replayed && request.resume.mode === "replay") {
    const history: unknown[] = [];
    for (const message of request.resume.replayTranscript) {
      history.push({
        type: "text",
        text: `Prior host transcript ${message.role}: ${JSON.stringify(message)}`,
      });
      for (const block of message.content)
        if (block.type === "image") history.push(wire(block));
    }
    content.unshift(...history);
  }

  return content;
}

export function sanitize(
  text: string,
  diagnosticSecrets: readonly string[],
): string {
  for (const secret of diagnosticSecrets)
    text = text.replaceAll(secret, "[redacted]");
  return text
    .replace(/\b(?:sk-ant-|sk-)[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, "$1 [redacted]")
    .replace(
      /((?:api[_-]?key|token|password|secret|authorization)\s*[=:]\s*)[^\s,;]+/gi,
      "$1[redacted]",
    )
    .split("")
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code === 9 || code === 10 || (code >= 32 && code !== 127);
    })
    .join("")
    .slice(-4096);
}
