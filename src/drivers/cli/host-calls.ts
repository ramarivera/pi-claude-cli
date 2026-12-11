import type { Socket } from "node:net";
import type { HostToolResult, JsonObject } from "../../contracts/index.js";
import { CliSessionState, MAX_FRAME, record } from "./session-state.js";

/** Host tool calls arriving over the host MCP socket, and their results. */
export abstract class CliSessionHostCalls extends CliSessionState {
  protected hostCall(packet: unknown, socket: Socket): void {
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
  protected send(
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
  protected cancelResult(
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
  protected async settleCalls(reason: string): Promise<void> {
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
}
