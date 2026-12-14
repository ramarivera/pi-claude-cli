import { spawn } from "node:child_process";
import { chmod, rm } from "node:fs/promises";
import {
  prepareLaunch,
  initialize,
  record,
  promptContent,
  sanitize,
} from "./launch.js";
import { HOST_MCP_NAME as HOST_SERVER } from "../host-tool-prompt.js";
import { createServer, type Server, type Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { join } from "node:path";
import type {
  ClaudeEventNormalizer,
  ClaudeDriverEvent,
  ClaudeDriverSession,
  DriverFactoryOptions,
  DriverPrompt,
  DriverSessionRequest,
  HostToolResult,
  JsonObject,
  RuntimeError,
  SpawnedProcessHandle,
  UnsequencedClaudeDriverEvent,
  InteractionResponse,
} from "../../contracts/index.js";
import { EventQueue, JsonLines, promptFrame } from "./framing.js";
import { ControlChannel } from "./controls.js";
import { ProjectedNativeCalls } from "../native-tool-calls.js";
import {
  PromptReceipts,
  attachCommandIds,
  issuePrompt,
} from "../prompt-receipts.js";
const MAX_FRAME = 1024 * 1024;
interface ParkedCall {
  name: string;
  socket: Socket;
  timer: ReturnType<typeof setTimeout>;
}
export class CliSession implements ClaudeDriverSession {
  readonly events = new EventQueue<ClaudeDriverEvent>();
  private readonly promptReceipts = new PromptReceipts((commandId, state) => {
    if (state === "started") this.active = true;
    this.emit({
      type: "observation",
      family: "diagnostic",
      subtype: "steering-admission",
      data: { commandId, state },
      attribution: {},
    });
  });
  private sequence = 0;
  private child!: SpawnedProcessHandle;
  private customSpawn = false;
  private readonly spawnAbort = new AbortController();
  private exitedResolved = false;
  private server!: Server;
  private sockets = new Set<Socket>();
  private parked = new Map<string, ParkedCall>();
  private settlements = new Map<
    string,
    {
      resolve: () => void;
      timer: ReturnType<typeof setTimeout>;
      socket: Socket;
    }
  >();
  private results = new Map<string, HostToolResult>();
  private closed = false;
  private failed = false;
  private active = false;
  private turnId: string | undefined;
  private closePromise: Promise<void> | undefined;
  private exited!: Promise<void>;
  private stderrBytes = 0;
  private stderr = "";
  private stderrDecoder = new StringDecoder("utf8");
  private diagnosticSecrets: string[] = [];
  private normalizer!: ClaudeEventNormalizer;
  private controls!: ControlChannel;
  private readonly projected = new ProjectedNativeCalls();
  private replayed = false;
  private constructor(
    private readonly request: DriverSessionRequest,
    private readonly options: DriverFactoryOptions,
    private readonly directory: string,
    private readonly shutdown: number,
  ) {}
  static async open(
    request: DriverSessionRequest,
    options: DriverFactoryOptions,
    executable: string,
    env: NodeJS.ProcessEnv,
    directory: string,
    shutdown: number,
  ): Promise<CliSession> {
    const session = new CliSession(request, options, directory, shutdown);
    try {
      await session.start(executable, env);
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }
  private emit(event: UnsequencedClaudeDriverEvent): void {
    this.events.push({
      ...event,
      attribution: { turnId: this.turnId, ...event.attribution },
      sequence: ++this.sequence,
    });
  }
  private fail(code: RuntimeError["code"], message: string): void {
    if (this.failed || this.closed) return;
    this.failed = true;
    this.normalizer?.flushPrompt?.();
    this.emit({
      type: "session_error",
      error: {
        code,
        message,
        ...(this.stderr
          ? {
              details: {
                stderr: sanitize(this.stderr, this.diagnosticSecrets),
                stderrTruncated: this.stderrBytes > 65536,
              },
            }
          : {}),
      },
      attribution: {},
    });
    void this.close();
  }
  private async start(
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

    const args = await prepareLaunch(this.request, this.directory, socketPath);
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
    this.normalizer = normalize;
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

        if (event.type === "turn_end") attachCommandIds(event, packet);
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

    await initialize(
      this.request,
      this.controls,
      this.child,
      this.customSpawn,
      this.shutdown,
      () => spawnError,
    );
  }
  private hostCall(packet: unknown, socket: Socket): void {
    if (record(packet) && packet.type === "diagnostic") {
      const phases = [
        "ready",
        "tools-listed",
        "call-received",
        "missing-tool-use-id",
        "unknown-tool",
        "duplicate-tool-use-id",
        "call-frame-limit",
        "protocol-error",
        "server-closed",
        "stdin-ended",
      ];
      if (typeof packet.phase !== "string" || !phases.includes(packet.phase))
        throw new Error("Malformed host MCP diagnostic");
      const hasCall = [
        "call-received",
        "duplicate-tool-use-id",
        "call-frame-limit",
      ].includes(packet.phase);
      if (
        hasCall &&
        (typeof packet.id !== "string" ||
          !packet.id ||
          typeof packet.name !== "string" ||
          !this.request.tools.some((tool) => tool.name === packet.name))
      )
        throw new Error("Malformed host MCP diagnostic attribution");
      this.emit({
        type: "observation",
        family: "diagnostic",
        subtype: "host-mcp-transport",
        data: {
          phase: packet.phase,
          ...(hasCall
            ? { id: packet.id as string, name: packet.name as string }
            : {}),
        },
        attribution: hasCall ? { toolUseId: packet.id as string } : {},
      });
      return;
    }
    if (
      record(packet) &&
      packet.type === "settled" &&
      typeof packet.id === "string"
    ) {
      const pending = this.settlements.get(packet.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.settlements.delete(packet.id);
        pending.resolve();
      }
      return;
    }
    if (
      !record(packet) ||
      packet.type !== "call" ||
      typeof packet.id !== "string" ||
      !packet.id ||
      typeof packet.name !== "string" ||
      !record(packet.arguments)
    )
      throw new Error("Malformed host MCP call");
    const { id, name } = packet;
    if (
      !this.request.tools.some((tool) => tool.name === name) ||
      this.parked.has(id)
    )
      throw new Error("Unknown or duplicate parked host tool");
    if (this.closed) {
      this.send(socket, id, this.cancelResult(id, name, "Session closed"));
      return;
    }
    const prior = this.results.get(id);
    if (prior) {
      if (prior.toolName !== name) throw new Error("Tool result name mismatch");
      this.send(socket, id, prior);
      return;
    }
    const timer = setTimeout(() => {
      this.parked.delete(id);
      const timeoutResult = this.cancelResult(
        id,
        name,
        "Host tool result deadline exceeded",
      );
      this.results.set(id, timeoutResult);
      this.send(socket, id, timeoutResult);
      this.emit({
        type: "session_error",
        error: {
          code: "timeout",
          message: `Host tool result deadline exceeded: ${id}`,
        },
        attribution: { toolUseId: id },
      });
    }, this.request.settings.toolResultTimeoutMs);
    this.parked.set(id, { name, socket, timer });
    this.emit({
      type: "host_tool_request",
      call: {
        type: "tool_call",
        id,
        name,
        arguments: packet.arguments as JsonObject,
      },
      attribution: { toolUseId: id },
    });
  }
  private send(
    socket: Socket,
    id: string,
    result: HostToolResult,
    acknowledge = false,
  ): Promise<void> {
    const packet = JSON.stringify({
      id,
      result: {
        content: result.content,
        isError: result.isError,
        ...(result.structuredContent
          ? { structuredContent: result.structuredContent }
          : {}),
        ...(result._meta ? { _meta: result._meta } : {}),
      },
    });
    if (Buffer.byteLength(packet) > MAX_FRAME) {
      this.fail("protocol", "Host tool result exceeds bridge frame limit");
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      if (acknowledge) {
        const timer = setTimeout(() => {
          this.settlements.delete(id);
          resolve();
        }, this.shutdown);
        this.settlements.set(id, { resolve, timer, socket });
      }
      socket.write(packet + "\n", (error) => {
        if (error && !this.closed)
          this.fail("transport", "Host tool result write failed");
        if (!acknowledge) resolve();
      });
    });
  }
  private cancelResult(
    id: string,
    name: string,
    reason: string,
  ): HostToolResult {
    return {
      toolCallId: id,
      toolName: name,
      content: [{ type: "text", text: reason }],
      isError: true,
    };
  }
  private async write(packet: unknown, duringClose = false): Promise<void> {
    if (this.closed && !duringClose) throw new Error("CLI session closed");
    const line = JSON.stringify(packet) + "\n";
    if (Buffer.byteLength(line) > MAX_FRAME)
      throw new Error("CLI input exceeds frame limit");
    await new Promise<void>((resolve, reject) => {
      this.child.stdin.write(line, (error) =>
        error ? reject(new Error("Claude stdin write failed")) : resolve(),
      );
    });
  }
  async submitPrompt(prompt: DriverPrompt): Promise<void> {
    if (prompt.priority && prompt.priority !== "next")
      throw new Error("CLI steering priorities unsupported");
    const steering = prompt.steering !== undefined;
    if (
      steering &&
      (this.turnId !== prompt.turnId ||
        (prompt.steering === "tool-boundary" && !this.active))
    )
      throw new Error("CLI steering requires the matching active turn");
    if (steering && prompt.priority !== "next")
      throw new Error("CLI tool-boundary steering requires next priority");
    if (this.active && !steering)
      throw new Error("CLI session already has an active turn");
    if (!steering) {
      this.turnId = prompt.turnId;
      this.active = true;
    }

    const content = promptContent(this.request, prompt, this.replayed);
    const receipt = steering
      ? this.promptReceipts.register(
          this.request.settings.toolResultTimeoutMs,
          prompt.commandId,
        )
      : undefined;
    try {
      const issued = issuePrompt(
        this.normalizer,
        this.request,
        prompt,
        (event) => this.emit(event),
        this.replayed,
      );

      // A child can answer before stdin acknowledges the write. A failed
      // write closes this session, so no later prompt can reuse its history.
      this.replayed = true;
      await this.write(
        promptFrame(
          content,
          prompt.priority,
          receipt?.uuid,
          issued,
          this.normalizer,
        ),
      );
      if (receipt) await receipt.accepted;
    } catch (error) {
      if (receipt)
        this.promptReceipts.cancel(receipt.uuid, "Steering write failed");
      this.active = false;
      this.fail("transport", "Claude prompt write failed");
      throw error;
    }
  }
  async deliverToolResults(results: readonly HostToolResult[]): Promise<void> {
    if (this.closed) throw new Error("CLI session closed");
    for (const result of results) {
      if (this.projected.deliver(result)) continue;
      if (
        !result.toolCallId ||
        !this.request.tools.some((tool) => tool.name === result.toolName)
      )
        throw new Error("Result has unknown host tool name or empty ID");
      const previous = this.results.get(result.toolCallId);
      if (previous) {
        if (JSON.stringify(previous) !== JSON.stringify(result))
          throw new Error("Conflicting duplicate tool result");
        continue;
      }
      if (this.results.size >= 4096)
        throw new Error("CLI session tool-result buffer limit reached");
      const call = this.parked.get(result.toolCallId);
      if (call && call.name !== result.toolName)
        throw new Error("Tool result name mismatch");
      this.results.set(result.toolCallId, result);
      if (call) {
        clearTimeout(call.timer);
        this.parked.delete(result.toolCallId);
        this.send(call.socket, result.toolCallId, result);
      }
    }
  }
  async answerInteraction(response: InteractionResponse): Promise<void> {
    if (this.closed) throw new Error("CLI session closed");
    await this.controls.answer(response);
  }
  async interrupt(reason = "Host interrupted"): Promise<void> {
    if (this.closed) return;

    this.normalizer?.cancelPrompt?.();
    await this.settleCalls(reason);
    await this.controls.cancelInteractions(reason);
    await this.controls.request(
      { subtype: "interrupt" },
      Math.max(1000, this.shutdown),
    );
  }
  private async settleCalls(reason: string): Promise<void> {
    this.projected.closeAll(reason);
    const settles: Promise<void>[] = [];
    for (const [id, call] of this.parked) {
      clearTimeout(call.timer);
      const cancellation = this.cancelResult(id, call.name, reason);
      this.results.set(id, cancellation);
      settles.push(this.send(call.socket, id, cancellation, true));
    }
    this.parked.clear();
    await Promise.all(settles);
  }
  close(): Promise<void> {
    this.projected.closeAll("Host session closed");
    this.closePromise ??= this.shutdownResources();
    return this.closePromise;
  }
  private async shutdownResources(): Promise<void> {
    this.closed = true;

    this.normalizer?.cancelPrompt?.();
    this.promptReceipts.close();
    await this.settleCalls("Host session closed");
    try {
      let controlTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.controls?.close(),
          new Promise<void>((resolve) => {
            controlTimer = setTimeout(resolve, this.shutdown);
          }),
        ]);
      } finally {
        clearTimeout(controlTimer);
      }
    } catch {
      /* stdin may already have failed; process cleanup still runs */
    }
    for (const socket of this.sockets) socket.end();
    this.child?.stdin.end();
    const pid = this.child?.pid;
    const kill = (signal: NodeJS.Signals) => {
      if (this.customSpawn) {
        try {
          this.child?.kill(signal);
        } catch {
          /* already gone */
        }
        return;
      }
      if (!pid) return;
      try {
        process.kill(-pid, signal);
      } catch {
        /* group may have already exited */
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (this.exited)
      await Promise.race([
        this.exited,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            if (this.customSpawn) this.spawnAbort.abort();
            kill("SIGTERM");
            resolve();
          }, this.shutdown);
        }),
      ]);
    if (timer) clearTimeout(timer);
    if (!this.customSpawn) {
      // Also terminate orphaned MCP grandchildren after the CLI leader exits.
      kill("SIGTERM");
    }
    if (this.exited && !this.exitedResolved) {
      let escalated = false;
      await Promise.race([
        this.exited,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            escalated = true;
            kill("SIGKILL");
            resolve();
          }, this.shutdown);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!this.customSpawn && !escalated) kill("SIGKILL");
    } else if (!this.customSpawn) {
      kill("SIGKILL");
    }
    if (this.exited) await this.exited;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (this.server?.listening)
      await new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.results.clear();
    await rm(this.directory, { recursive: true, force: true });
    this.emit({
      type: "session_closed",
      reason: this.failed ? "error" : "closed",
      attribution: {},
    });
    this.events.end();
  }
}
