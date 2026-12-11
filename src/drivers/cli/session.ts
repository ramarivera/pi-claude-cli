import { rm } from "node:fs/promises";
import type {
  ClaudeDriverSession,
  DriverFactoryOptions,
  DriverPrompt,
  DriverSessionRequest,
  HostToolResult,
  InteractionResponse,
} from "../../contracts/index.js";
import { CliSessionStart } from "./session-start.js";

/** One `claude -p` stream-json session. */
export class CliSession extends CliSessionStart implements ClaudeDriverSession {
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
    if (!this.replayed && this.request.resume.mode === "replay") {
      const history: unknown[] = [];
      for (const message of this.request.resume.replayTranscript) {
        history.push({
          type: "text",
          text: `Prior host transcript ${message.role}: ${JSON.stringify(message)}`,
        });
        for (const block of message.content)
          if (block.type === "image") history.push(wire(block));
      }
      content.unshift(...history);
    }
    const receipt = steering
      ? this.promptReceipts.register(
          this.request.settings.toolResultTimeoutMs,
          prompt.commandId,
        )
      : undefined;
    try {
      await this.write({
        type: "user",
        message: { role: "user", content },
        parent_tool_use_id: null,
        ...(prompt.priority ? { priority: prompt.priority } : {}),
        ...(receipt ? { uuid: receipt.uuid } : {}),
      });
      if (receipt) await receipt.accepted;
      this.replayed = true;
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
    await this.settleCalls(reason);
    await this.controls.cancelInteractions(reason);
    await this.controls.request(
      { subtype: "interrupt" },
      Math.max(1000, this.shutdown),
    );
  }
  close(): Promise<void> {
    this.projected.closeAll("Host session closed");
    this.closePromise ??= this.shutdownResources();
    return this.closePromise;
  }
  protected async shutdownResources(): Promise<void> {
    this.closed = true;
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
