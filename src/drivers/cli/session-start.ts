import { spawn } from "node:child_process";
import { chmod, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonObject } from "../../contracts/index.js";
import { JsonLines } from "./framing.js";
import { ControlChannel } from "./controls.js";
import { NATIVE_TOOL_GATE_CALLBACK } from "../native-tool-gate.js";
import { hostToolSystemPrompt } from "../host-tool-prompt.js";
import { CliSessionHostCalls } from "./host-calls.js";
import { HOST_SERVER, record } from "./session-state.js";

/** Launching Claude Code: files, arguments, spawn, framing and initialize. */
export abstract class CliSessionStart extends CliSessionHostCalls {
  protected async start(
    executable: string,
    env: NodeJS.ProcessEnv,
  ): Promise<void> {
    this.diagnosticSecrets = Object.entries(env)
      .filter(
        ([key, value]) =>
          /key|token|secret|password|authorization/i.test(key) &&
          value &&
          value.length >= 4,
      )
      .map(([, value]) => value!);
    this.controls = new ControlChannel(
      this.request,
      (packet) => this.write(packet, true),
      (event) => this.emit(event),
      (message) => this.fail("transport", message),
    );
    this.controls.projectNativeCall = (call) =>
      this.projected.park(
        call,
        this.request.settings.toolResultTimeoutMs,
        (projected) =>
          this.emit({
            type: "host_tool_request",
            call: projected,
            attribution: { toolUseId: projected.id },
          }),
      );
    const socketPath = join(this.directory, "host.sock");
    this.server = createServer((socket) => {
      this.sockets.add(socket);
      const frames = new JsonLines((packet) => this.hostCall(packet, socket));
      socket.on("data", (chunk: Buffer) => {
        try {
          frames.push(chunk);
        } catch {
          this.fail("protocol", "Invalid host MCP bridge frame");
        }
      });
      socket.on("error", () =>
        this.fail("transport", "Host MCP bridge socket failed"),
      );
      socket.on("close", () => {
        this.sockets.delete(socket);
        this.emit({
          type: "observation",
          family: "diagnostic",
          subtype: "host-mcp-transport",
          data: { phase: "socket-closed", sessionClosing: this.closed },
          attribution: {},
        });
        for (const [id, pending] of this.settlements)
          if (pending.socket === socket) {
            clearTimeout(pending.timer);
            pending.resolve();
            this.settlements.delete(id);
          }
        for (const [id, call] of this.parked)
          if (call.socket === socket) {
            clearTimeout(call.timer);
            this.parked.delete(id);
          }
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(socketPath, resolve);
    });
    this.server.on("error", () =>
      this.fail("transport", "Host MCP IPC listener failed"),
    );
    await chmod(socketPath, 0o600);
    const toolFile = join(this.directory, "tools.json");
    const promptFile = join(this.directory, "system.txt");
    const mcpFile = join(this.directory, "mcp.json");
    const tools = this.request.tools.map(({ owner: _owner, ...tool }) => tool);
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
    for (const server of this.request.settings.userMcpServers)
      mcpServers[server.name] = JSON.parse(
        JSON.stringify(server.config),
      ) as JsonObject;
    const promptText = hostToolSystemPrompt(this.request);
    const appendPreset =
      this.request.settings.systemPromptMode === "append-preset";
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
      this.request.model,
      "--tools",
      this.request.settings.claudeTools.join(","),
      "--strict-mcp-config",
      "--mcp-config",
      mcpFile,
      "--setting-sources",
      (this.request.settings.settingSources ?? []).join(","),
      "--no-session-persistence",
      ...(this.request.settings.toolMode === "read-only"
        ? ["--permission-mode", "plan"]
        : []),
    ];
    if (this.request.settings.effort)
      args.push("--effort", this.request.settings.effort);
    if (this.request.settings.forwardSubagentText)
      args.push("--forward-subagent-text");
    if (this.request.settings.maxTurns !== undefined)
      args.push("--max-turns", String(this.request.settings.maxTurns));
    if (this.request.settings.maxBudgetUsd !== undefined)
      args.push("--max-budget-usd", String(this.request.settings.maxBudgetUsd));
    const normalize = this.options.normalizerFactory!({
      tools: this.request.tools,
      hostMcpServerName: HOST_SERVER,
      requestedModel: this.request.model,
      ...(this.request.settings.nativeToolCalls === "host"
        ? {
            nativeToolCalls: "host" as const,
            nativeTools: this.request.settings.claudeTools,
          }
        : {}),
    });
    const frames = new JsonLines((packet) => {
      if (this.promptReceipts.handle(packet)) return;
      if (this.controls.handle(packet)) return;
      for (const event of normalize.normalize(packet)) {
        if (
          event.type === "turn_end" &&
          !event.attribution.parentToolUseId &&
          !event.attribution.agentId
        )
          this.active = false;
        if (event.type === "turn_end" && record(packet)) {
          const ids = [
            packet.user_message_uuid,
            ...(Array.isArray(packet.user_message_uuids)
              ? packet.user_message_uuids
              : []),
          ].filter((id): id is string => typeof id === "string");
          if (ids.length) event.commandIds = ids;
        }
        this.emit(event);
      }
    });
    let framesEnded = false;
    let eofTimer: ReturnType<typeof setTimeout> | undefined;
    let groupTimer: ReturnType<typeof setTimeout> | undefined;
    let stdoutGraceTimer: ReturnType<typeof setTimeout> | undefined;
    const finishFrames = () => {
      if (framesEnded) return;
      framesEnded = true;
      try {
        frames.end();
      } catch {
        this.fail("protocol", "Invalid trailing Claude JSON frame");
      }
    };
    let spawnError: Error | undefined;
    let defaultChild: ReturnType<typeof spawn> | undefined;
    if (this.options.spawnProcess) {
      this.customSpawn = true;
      this.child = this.options.spawnProcess({
        command: executable,
        args: [...args],
        cwd: this.request.identity.cwd,
        env,
        signal: this.spawnAbort.signal,
      });
      this.exited = new Promise((resolve) => {
        let settled = false;
        const onError = (error: Error) => {
          if (
            error.name !== "AbortError" &&
            (this.child.pid === undefined ||
              this.child.exitCode !== null ||
              this.child.signalCode != null)
          )
            finalize(null, null, true);
        };
        const finalize = (
          code: number | null,
          signal: NodeJS.Signals | null,
          fromError = false,
        ) => {
          if (settled) return;
          settled = true;
          this.exitedResolved = true;
          this.child.off("error", onError);
          clearTimeout(eofTimer);
          clearTimeout(groupTimer);
          clearTimeout(stdoutGraceTimer);
          this.stderr += this.stderrDecoder.end();
          finishFrames();
          if (!this.closed && !fromError) {
            if (code !== 0)
              this.fail(
                "runtime",
                `Claude exited (${signal ?? code ?? "unknown"}); stderr bytes: ${this.stderrBytes}`,
              );
            else if (this.active)
              this.fail("transport", "Claude closed without a terminal result");
            else void this.close();
          }
          resolve();
        };
        const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
          if (settled) return;
          if (!this.closed && !this.child.stdout.readableEnded) {
            const done = () => finalize(code, signal);
            this.child.stdout.once("end", done);
            stdoutGraceTimer = setTimeout(
              () => {
                this.child.stdout.off("end", done);
                done();
              },
              Math.min(200, Math.max(25, this.shutdown)),
            );
            return;
          }
          finalize(code, signal);
        };
        this.child.once("exit", onExit);
        this.child.on("error", onError);
        if (this.child.exitCode !== null || this.child.signalCode != null)
          onExit(this.child.exitCode, this.child.signalCode ?? null);
      });
    } else {
      const child = spawn(executable, args, {
        cwd: this.request.identity.cwd,
        env,
        stdio: "pipe",
        detached: true,
      });
      defaultChild = child;
      this.child = child;
      const killGroup = (signal: NodeJS.Signals) => {
        if (!child.pid) return;
        try {
          process.kill(-child.pid, signal);
        } catch {
          /* already gone */
        }
      };
      child.once("exit", () => {
        if (this.closed) return;
        killGroup("SIGTERM");
        groupTimer = setTimeout(() => killGroup("SIGKILL"), this.shutdown);
      });
      this.exited = new Promise((resolve) => {
        child.once("close", (code, signal) => {
          this.exitedResolved = true;
          clearTimeout(eofTimer);
          clearTimeout(groupTimer);
          this.stderr += this.stderrDecoder.end();
          finishFrames();
          if (!this.closed) {
            if (code !== 0)
              this.fail(
                "runtime",
                `Claude exited (${signal ?? code ?? "unknown"}); stderr bytes: ${this.stderrBytes}`,
              );
            else if (this.active)
              this.fail("transport", "Claude closed without a terminal result");
            else void this.close();
          }
          resolve();
        });
      });
    }
    this.child.stdout.on("data", (chunk: Buffer) => {
      try {
        frames.push(chunk);
      } catch {
        this.fail("protocol", "Invalid or oversized Claude JSON frame");
      }
    });
    this.child.stdout.once("end", () => {
      finishFrames();
      if (!this.closed)
        eofTimer = setTimeout(
          () => {
            if (this.active)
              this.fail(
                "transport",
                "Claude stdout closed without a terminal result",
              );
            else void this.close();
          },
          Math.max(25, this.shutdown),
        );
    });
    this.child.stdout.on("error", () =>
      this.fail("transport", "Claude stdout failed"),
    );
    if (this.child.stderr) {
      this.child.stderr.on("error", () =>
        this.fail("transport", "Claude stderr failed"),
      );
      this.child.stderr.on("data", (chunk: Buffer) => {
        this.stderrBytes += chunk.length;
        this.stderr = (this.stderr + this.stderrDecoder.write(chunk)).slice(
          -65536,
        );
      });
    }
    this.child.stdin.on("error", () =>
      this.fail(
        "transport",
        "Claude stdin failed (EPIPE or transport failure)",
      ),
    );
    this.child.on("error", (error) => {
      spawnError ??= error;
      this.fail("spawn", "Claude process failed to spawn");
    });
    if (defaultChild) {
      await new Promise<void>((resolve, reject) => {
        defaultChild.once("spawn", resolve);
        defaultChild.once("error", reject);
      });
    }
    const init = this.controls.request(
      {
        subtype: "initialize",
        hooks:
          this.request.settings.nativeToolGate ||
          this.request.settings.nativeToolCalls === "host"
            ? {
                PreToolUse: [{ hookCallbackIds: [NATIVE_TOOL_GATE_CALLBACK] }],
              }
            : {},
        supportedDialogKinds: [],
        forwardSubagentText: this.request.settings.forwardSubagentText ?? false,
      },
      Math.max(1000, this.shutdown * 5),
    );
    const initialized = this.customSpawn
      ? await new Promise<Record<string, unknown>>((resolve, reject) => {
          const onError = (error: Error) => reject(error);
          this.child.once("error", onError);
          init.then(
            (value) => {
              this.child.off("error", onError);
              resolve(value);
            },
            (error) => {
              this.child.off("error", onError);
              reject(spawnError ?? error);
            },
          );
        })
      : await init;
    if (this.request.settings.effort) {
      const models = initialized.models;
      const model = Array.isArray(models)
        ? models.find(
            (row) =>
              record(row) &&
              (row.value === this.request.model ||
                row.resolvedModel === this.request.model),
          )
        : undefined;
      if (
        !record(model) ||
        model.supportsEffort !== true ||
        !Array.isArray(model.supportedEffortLevels) ||
        !model.supportedEffortLevels.includes(this.request.settings.effort)
      )
        throw new Error(
          `Unsupported effort ${this.request.settings.effort} for exact Claude model ${this.request.model}`,
        );
    }
  }
}
