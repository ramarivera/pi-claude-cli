import type { Server, Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import type {
  ClaudeDriverEvent,
  DriverFactoryOptions,
  DriverSessionRequest,
  HostToolResult,
  RuntimeError,
  SpawnedProcessHandle,
  UnsequencedClaudeDriverEvent,
} from "../../contracts/index.js";
import { EventQueue } from "./framing.js";
import type { ControlChannel } from "./controls.js";
import { ProjectedNativeCalls } from "../native-tool-calls.js";
import { PromptReceipts } from "../prompt-receipts.js";
import { HOST_MCP_NAME } from "../host-tool-prompt.js";

export const HOST_SERVER = HOST_MCP_NAME;
export const MAX_FRAME = 1024 * 1024;

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface ParkedCall {
  name: string;
  socket: Socket;
  timer: ReturnType<typeof setTimeout>;
}
/** A CLI session's state, events and failure path. */
export abstract class CliSessionState {
  readonly events = new EventQueue<ClaudeDriverEvent>();
  protected readonly promptReceipts = new PromptReceipts((commandId, state) => {
    if (state === "started") this.active = true;
    this.emit({
      type: "observation",
      family: "diagnostic",
      subtype: "steering-admission",
      data: { commandId, state },
      attribution: {},
    });
  });
  protected sequence = 0;
  protected child!: SpawnedProcessHandle;
  protected customSpawn = false;
  protected readonly spawnAbort = new AbortController();
  protected exitedResolved = false;
  protected server!: Server;
  protected sockets = new Set<Socket>();
  protected parked = new Map<string, ParkedCall>();
  protected settlements = new Map<
    string,
    {
      resolve: () => void;
      timer: ReturnType<typeof setTimeout>;
      socket: Socket;
    }
  >();
  protected results = new Map<string, HostToolResult>();
  protected closed = false;
  protected failed = false;
  protected active = false;
  protected turnId: string | undefined;
  protected closePromise: Promise<void> | undefined;
  protected exited!: Promise<void>;
  protected stderrBytes = 0;
  protected stderr = "";
  protected stderrDecoder = new StringDecoder("utf8");
  protected diagnosticSecrets: string[] = [];
  protected controls!: ControlChannel;
  protected readonly projected = new ProjectedNativeCalls();
  protected replayed = false;
  protected constructor(
    protected readonly request: DriverSessionRequest,
    protected readonly options: DriverFactoryOptions,
    protected readonly directory: string,
    protected readonly shutdown: number,
  ) {}
  protected emit(event: UnsequencedClaudeDriverEvent): void {
    this.events.push({
      ...event,
      attribution: { turnId: this.turnId, ...event.attribution },
      sequence: ++this.sequence,
    });
  }
  protected fail(code: RuntimeError["code"], message: string): void {
    if (this.failed || this.closed) return;
    this.failed = true;
    this.emit({
      type: "session_error",
      error: {
        code,
        message,
        ...(this.stderr
          ? {
              details: {
                stderr: this.sanitize(this.stderr),
                stderrTruncated: this.stderrBytes > 65536,
              },
            }
          : {}),
      },
      attribution: {},
    });
    void this.close();
  }
  protected sanitize(text: string): string {
    for (const secret of this.diagnosticSecrets)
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
  protected async write(packet: unknown, duringClose = false): Promise<void> {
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
  abstract close(): Promise<void>;
}
