import type {
  HostRoundRequest,
  RuntimeSettings,
  InteractionRequest,
  InteractionResponse,
  NativeToolDecisionRequest,
  NativeToolPolicy,
} from "../contracts/index.js";

type ToolUseRequest = Extract<InteractionRequest, { kind: "tool-use" }>;

/** MCP credentials stay with the driver; the policy sees only their names. */
function policyRound(
  round: HostRoundRequest,
): NativeToolDecisionRequest["round"] {
  const {
    auth: _auth,
    signal: _signal,
    activeSteering: _steering,
    ...context
  } = round;
  const redact = (values?: Readonly<Record<string, string>>) =>
    values &&
    Object.fromEntries(Object.keys(values).map((name) => [name, "[redacted]"]));
  return {
    ...context,
    settings: {
      ...context.settings,
      userMcpServers: context.settings.userMcpServers.map((server) => ({
        name: server.name,
        config:
          server.config.type === "stdio"
            ? { ...server.config, env: redact(server.config.env) }
            : { ...server.config, headers: redact(server.config.headers) },
      })),
    },
  };
}

/** The host's policy decides; a missing policy, a throw or a malformed answer denies. */
export async function decideNativeTool(
  request: ToolUseRequest,
  round: HostRoundRequest,
  policy: NativeToolPolicy | undefined,
  signal: AbortSignal = new AbortController().signal,
): Promise<InteractionResponse> {
  const deny = (message: string): InteractionResponse => ({
    kind: "tool-use",
    requestId: request.requestId,
    decision: { behavior: "deny", message },
  });
  if (!policy) return deny("No host tool policy is configured");
  try {
    const decision = await policy(
      {
        call: {
          id: request.toolUseId,
          name: request.toolName,
          input: structuredClone(request.input),
        },
        owner: request.owner,
        ...(request.agentId ? { agentId: request.agentId } : {}),
        round: policyRound(round),
      },
      signal,
    );
    if (decision?.behavior === "allow")
      return {
        kind: "tool-use",
        requestId: request.requestId,
        decision: { behavior: "allow" },
      };
    if (decision?.behavior === "deny")
      return deny(
        typeof decision.message === "string" && decision.message
          ? decision.message
          : "The host denied this tool call",
      );
    return deny("The host tool policy returned no decision");
  } catch {
    return deny("The host tool policy failed");
  }
}

/**
 * Pending host decisions for one Claude session. A decision isn't part of the
 * session's cleanup: when the driver cancels the interaction (its deadline,
 * Claude cancelling the hook, or the session closing) the policy's signal is
 * aborted and a late answer is dropped instead of being sent.
 */
export class NativeToolDecisions {
  private readonly pending = new Map<
    string,
    { controller: AbortController; request: ToolUseRequest }
  >();

  constructor(
    private readonly policy: NativeToolPolicy | undefined,
    /** Sends a live decision; its own write failures still fail the session. */
    private readonly answer: (
      response: InteractionResponse,
      request: ToolUseRequest,
    ) => void,
  ) {}

  start(request: ToolUseRequest, round: HostRoundRequest): void {
    this.pending.get(request.requestId)?.controller.abort();
    const controller = new AbortController();
    this.pending.set(request.requestId, { controller, request });
    void decideNativeTool(request, round, this.policy, controller.signal).then(
      (response) => {
        if (controller.signal.aborted) return;
        this.pending.delete(request.requestId);
        this.answer(response, request);
      },
    );
  }

  /** The driver stopped waiting (its deadline or Claude's cancel): it denies. */
  cancel(requestId: string): ToolUseRequest | undefined {
    const pending = this.pending.get(requestId);
    pending?.controller.abort();
    this.pending.delete(requestId);
    return pending?.request;
  }

  cancelAll(): void {
    for (const { controller } of this.pending.values()) controller.abort();
    this.pending.clear();
  }
}

/** The gate follows the runtime's policy only: a host-set flag can't turn it on. */
export function gateSettings(
  settings: RuntimeSettings,
  hasPolicy: boolean,
): RuntimeSettings {
  if (hasPolicy) return { ...settings, nativeToolGate: true };
  if (settings.nativeToolGate === undefined) return settings;
  const { nativeToolGate: _gate, ...rest } = settings;
  return rest;
}
