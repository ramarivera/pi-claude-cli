#!/usr/bin/env node
/**
 * OFFLINE Claude Code double for model listing: answers `initialize` with a
 * model list and records what it was sent. No inference, credentials or network.
 *
 * PCC_MODELS_MODE: `ok` (default), `error` (refuses initialize), `exit`
 * (exits on initialize), `silent` (never answers), `stubborn` (never answers
 * and ignores SIGTERM and the end of stdin).
 */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const receipt = process.env.PCC_RECEIPT;
const record = (entry: Record<string, unknown>) => {
  if (receipt) appendFileSync(receipt, `${JSON.stringify(entry)}\n`);
};
const send = (packet: unknown) =>
  process.stdout.write(`${JSON.stringify(packet)}\n`);

if (args.includes("--version")) {
  process.stdout.write("2.1.332 (Offline Claude double)\n");
} else {
  record({
    event: "start",
    args,
    cwd: process.cwd(),
    apiKey: process.env.ANTHROPIC_API_KEY ?? null,
    baseUrl: process.env.ANTHROPIC_BASE_URL ?? null,
    claudeAiMcp: process.env.ENABLE_CLAUDEAI_MCP_SERVERS ?? null,
    inherited: process.env.PCC_INHERITED ?? null,
  });
  const mode = process.env.PCC_MODELS_MODE ?? "ok";
  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    const packet = JSON.parse(line) as {
      type: string;
      request_id?: string;
      request?: { subtype?: string };
    };
    record({
      event: "packet",
      type: packet.type,
      subtype: packet.request?.subtype,
    });
    if (packet.type === "user") process.exit(9);
    if (packet.type !== "control_request") return;
    if (packet.request?.subtype !== "initialize") {
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: packet.request_id,
          response: {},
        },
      });
      return;
    }
    if (mode === "silent" || mode === "stubborn") return;
    if (mode === "exit") process.exit(7);
    if (mode === "error") {
      send({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: packet.request_id,
          error: "offline refusal",
        },
      });
      return;
    }
    send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: packet.request_id,
        response: {
          commands: [],
          agents: [],
          output_style: "default",
          available_output_styles: [],
          models: JSON.parse(
            process.env.PCC_MODELS ??
              JSON.stringify([
                {
                  value: "default",
                  resolvedModel: "offline-large-1",
                  displayName: "Default (recommended)",
                  description: "Offline default",
                  supportsEffort: true,
                  supportedEffortLevels: [
                    "low",
                    "medium",
                    "high",
                    "xhigh",
                    "max",
                  ],
                },
                {
                  value: "offline-small-1",
                  displayName: "Offline small",
                  supportsEffort: false,
                },
              ]),
          ),
          account: {},
        },
      },
    });
  });
  if (mode === "stubborn") {
    process.on("SIGTERM", () => record({ event: "sigterm-ignored" }));
    setInterval(() => undefined, 1000);
  }
  lines.on("close", () => {
    record({ event: "stdin-closed" });
    if (mode !== "stubborn") process.exit(0);
  });
}
