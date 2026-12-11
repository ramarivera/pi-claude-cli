import {
  resolveResumePlan,
  type AssistantContent,
  type CallUsage,
  type ClaudeDriverEvent,
  type ClaudeDriverSession,
  type ClaudeRoundEvent,
  type ClaudeRuntime,
  type ClaudeRuntimeOptions,
  type ContentDelta,
  type DriverSessionRequest,
  type HistoryInvalidationReason,
  type HostRoundRequest,
  type HostSessionIdentity,
  type HostToolCall,
  type HostToolResult,
  type InteractionRequest,
  type InteractionResponse,
  type RuntimeError,
  type SessionIdentity,
  type TranscriptMessage,
  type Usage,
} from "../contracts/index.js";
import { Channel } from "./channel.js";
import { gateSettings, NativeToolDecisions } from "./native-tool-policy.js";
import {
  NativeResultWaiters,
  nativeToolCallName,
  projectedNativeName,
} from "../drivers/native-tool-calls.js";
import { effectiveSettings } from "./tool-mode.js";
import { randomUUID } from "node:crypto";
import {
  currentPrompt,
  currentPromptMessages,
  digest,
  identity,
  messageDigest,
  precedingHistory,
} from "./history.js";

interface Message {
  id: string;
  blocks: Map<number, AssistantContent>;
  partialJson: Map<number, string>;
  snapshotIds: Set<string>;
  snapshotIndexes: Map<string, readonly number[]>;
  ended: boolean;
  model?: string;
  usage?: Usage;
  stopReason?: string;
}
interface ParkedCall {
  call: HostToolCall;
  timer: ReturnType<typeof setTimeout>;
}
interface CompletedProposal {
  call: HostToolCall;
  dispatched: boolean;
  released: boolean;
  resultForwarded: boolean;
  timer?: ReturnType<typeof setTimeout>;
}
interface Round {
  request: HostRoundRequest;
  channel: Channel<ClaudeRoundEvent>;
  messages: Map<string, Message>;
  proposals: Map<string, HostToolCall>;
  done: boolean;
  finished: Promise<void>;
  settle: () => void;
  abort?: () => void;
  steeringStop?: AbortController;
  admissionStop?: AbortController;
  steeringPump?: Promise<void>;
  deferredTerminal?: Extract<ClaudeDriverEvent, { type: "turn_end" }>;
}
interface QueuedSteering {
  contents: readonly (readonly import("../contracts/index.js").UserContent[])[];
  commandId: string;
  accepted: boolean;
  started: boolean;
  timer?: ReturnType<typeof setTimeout>;
}
interface Session {
  identity: SessionIdentity;
  driver: ClaudeDriverSession;
  request: HostRoundRequest;
  expected: TranscriptMessage[];
  active?: Round;
  backlog: ClaudeDriverEvent[];
  parked: Map<string, ParkedCall>;
  delivered: Map<string, HostToolResult>;
  completedProposals: Map<string, CompletedProposal>;
  projectedMessages: Set<string>;
  turnId?: string;
  turnUsage: Usage;
  lastCost?: number;
  sequence: number;
  closed: boolean;
  closing?: Promise<void>;
  pump: Promise<void>;
  failure?: RuntimeError;
  invalidated?: HistoryInvalidationReason;
  operations: Set<Promise<void>>;
  queuedSteering?: QueuedSteering;
  continuation?: QueuedSteering;
}
const zero = (): Usage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});
const tokenKeys = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
] as const;
function add(a: Usage, b: Usage): Usage {
  const sum = { ...a };
  for (const key of tokenKeys) sum[key] += b[key];
  if (b.cacheCreationEphemeral5mInputTokens !== undefined)
    sum.cacheCreationEphemeral5mInputTokens =
      (sum.cacheCreationEphemeral5mInputTokens ?? 0) +
      b.cacheCreationEphemeral5mInputTokens;
  if (b.cacheCreationEphemeral1hInputTokens !== undefined)
    sum.cacheCreationEphemeral1hInputTokens =
      (sum.cacheCreationEphemeral1hInputTokens ?? 0) +
      b.cacheCreationEphemeral1hInputTokens;
  if (b.reasoningTokens !== undefined)
    sum.reasoningTokens = (sum.reasoningTokens ?? 0) + b.reasoningTokens;
  return sum;
}
function error(code: RuntimeError["code"], message: string): RuntimeError {
  return {
    code,
    message: message
      .replace(/\b(?:sk-ant-|sk-)[A-Za-z0-9_-]+/g, "[redacted]")
      .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, "$1 [redacted]")
      .replace(
        /((?:api[_-]?key|token|password|secret|authorization)\s*[=:]\s*)[^\s,;]+/gi,
        "$1[redacted]",
      )
      .slice(0, 1024),
  };
}
function failure(
  value: unknown,
  code: RuntimeError["code"] = "runtime",
): RuntimeError {
  if (
    value &&
    typeof value === "object" &&
    "code" in value &&
    "message" in value &&
    typeof value.message === "string" &&
    [
      "auth",
      "unsupported",
      "spawn",
      "protocol",
      "transport",
      "timeout",
      "runtime",
      "history",
      "tool-correlation",
      "closed",
      "aborted",
    ].includes(String(value.code))
  )
    return error(value.code as RuntimeError["code"], value.message);
  return error(
    code,
    value instanceof Error ? value.message : "Claude operation failed",
  );
}
function copy(content: AssistantContent): AssistantContent {
  return content.type === "tool_call"
    ? { ...content, arguments: structuredClone(content.arguments) }
    : { ...content };
}
function contentOf(round: Round): AssistantContent[] {
  const output: AssistantContent[] = [],
    ids = new Set<string>();
  for (const message of round.messages.values()) {
    for (const [, content] of [...message.blocks].sort(([a], [b]) => a - b)) {
      if (content.type === "tool_call") {
        if (ids.has(content.id)) continue;
        ids.add(content.id);
        output.push(copy(round.proposals.get(content.id) ?? content));
      } else if (content.type !== "text" || content.text !== "")
        output.push(copy(content));
    }
  }
  for (const call of round.proposals.values())
    if (!ids.has(call.id)) output.push(copy(call));
  return output;
}
function untilStopped<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  late?: (value: T) => void,
): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    let stopped = signal.aborted;
    const abort = () => {
      stopped = true;
      resolve(undefined);
    };
    if (stopped) resolve(undefined);
    else signal.addEventListener("abort", abort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        if (stopped) late?.(value);
        else resolve(value);
      },
      (cause: unknown) => {
        signal.removeEventListener("abort", abort);
        if (!stopped) reject(cause);
      },
    );
  });
}
function message(round: Round, id: string): Message {
  let existing = round.messages.get(id);
  if (!existing) {
    existing = {
      id,
      blocks: new Map(),
      partialJson: new Map(),
      snapshotIds: new Set(),
      snapshotIndexes: new Map(),
      ended: false,
    };
    round.messages.set(id, existing);
  }
  return existing;
}
function permission(
  request: Exclude<InteractionRequest, { kind: "tool-use" }>,
  round: HostRoundRequest,
): InteractionResponse {
  if (request.kind === "permission") {
    const host = round.tools.some(
      (tool) => request.toolName === `mcp__host__${tool.name}`,
    );
    const settings = effectiveSettings(round.settings);
    const native = settings.claudeTools.includes(request.toolName);
    const userMcp = settings.userMcpServers.some((server) =>
      request.toolName.startsWith(`mcp__${server.name}__`),
    );
    return {
      kind: "permission",
      requestId: request.requestId,
      decision:
        host || native || userMcp
          ? { behavior: "allow", updatedInput: request.input }
          : {
              behavior: "deny",
              message: `Tool ${request.toolName} isn't enabled for this session`,
            },
    };
  }
  if (request.kind === "elicitation")
    return {
      kind: "elicitation",
      requestId: request.requestId,
      decision: { action: "decline" },
    };
  return {
    kind: "unsupported",
    requestId: request.requestId,
    error: `Host dialog ${request.dialogKind} isn't supported`,
  };
}

/** Results in one host batch may be committed in a different completion order. */
function reconcile(
  expected: readonly TranscriptMessage[],
  appended: readonly TranscriptMessage[],
  argumentRevisions: ReadonlyMap<string, HostToolCall>,
): TranscriptMessage[] | undefined {
  const remaining = [...expected];
  for (const entry of appended) {
    const hash = messageDigest(entry);
    if (entry.role === "tool_result" && remaining[0]?.role === "tool_result") {
      let end = 0;
      while (remaining[end]?.role === "tool_result") end++;
      const index = remaining
        .slice(0, end)
        .findIndex((candidate) => messageDigest(candidate) === hash);
      if (index < 0) return;
      remaining.splice(index, 1);
    } else {
      if (
        !remaining[0] ||
        !acknowledgesMessage(remaining[0], entry, argumentRevisions)
      )
        return;
      remaining.shift();
    }
  }
  return remaining;
}

/**
 * Host hooks can revise current call arguments before recording the assistant.
 * Only newly correlated results authorize this comparison; the rest of the
 * recorded message and all previously acknowledged history still match exactly.
 */
function acknowledgesMessage(
  expected: TranscriptMessage,
  recorded: TranscriptMessage,
  argumentRevisions: ReadonlyMap<string, HostToolCall>,
): boolean {
  if (messageDigest(expected) === messageDigest(recorded)) return true;
  if (
    expected.role !== "assistant" ||
    recorded.role !== "assistant" ||
    expected.content.length !== recorded.content.length
  )
    return false;
  const content = recorded.content.map((block, index) => {
    const original = expected.content[index];
    if (
      block.type !== "tool_call" ||
      original.type !== "tool_call" ||
      block.id !== original.id ||
      block.name !== original.name
    )
      return block;
    const proposal = argumentRevisions.get(original.id);
    if (!proposal || digest(proposal) !== digest(original)) return block;
    return { ...block, arguments: original.arguments };
  });
  return messageDigest(expected) === messageDigest({ ...recorded, content });
}

/** The selected driver is the only transport; no cross-driver retry or global state. */
/** Native projection entries a runtime holds, for leak checks. */
const nativeBookkeeping = new WeakMap<ClaudeRuntime, () => number>();
export function nativeBookkeepingSize(runtime: ClaudeRuntime): number {
  return nativeBookkeeping.get(runtime)?.() ?? 0;
}

/** How long a host's early release waits for Claude's hook to park. */
const NATIVE_PARK_GRACE_MS = 2000;

export function createClaudeRuntime(
  options: ClaudeRuntimeOptions,
): ClaudeRuntime {
  const sessions = new Map<string, Session>();
  const opening = new Map<string, Promise<Session>>();
  const acquiring = new Map<
    string,
    Promise<{ session: Session; rebuilt: boolean }>
  >();
  const invalidated = new Map<string, HistoryInvalidationReason>();
  let closed = false;

  const finish = (
    session: Session,
    round: Round,
    reason: Extract<ClaudeRoundEvent, { type: "round_end" }>["reason"],
    runtimeError?: RuntimeError,
    terminal?: Extract<ClaudeDriverEvent, { type: "turn_end" }>,
  ): void => {
    if (round.done) return;
    if (reason === "toolUse")
      for (const id of round.proposals.keys()) {
        const proposal = session.completedProposals.get(id);
        if (proposal) proposal.released = true;
      }
    round.done = true;
    round.steeringStop?.abort();
    round.settle();
    round.request.signal?.removeEventListener(
      "abort",
      round.abort as EventListener,
    );
    const content = contentOf(round).filter(
      (block) =>
        block.type !== "tool_call" ||
        !policyState.get(round)?.dropped.has(block.id),
    );
    let roundUsage: Usage | undefined;
    const callUsage: CallUsage[] = [];
    for (const msg of round.messages.values()) {
      if (msg.usage) {
        callUsage.push({
          messageId: msg.id,
          model: msg.model,
          usage: structuredClone(msg.usage),
        });
        roundUsage = add(roundUsage ?? zero(), msg.usage);
      }
    }
    if (terminal?.usage) {
      // Message usage is per assistant step. Result usage is per turn, while
      // modelUsage/cost are cumulative query reports; never sum their totals.
      const reported = terminal.usage;
      const priorBuckets = {
        e5m: roundUsage?.cacheCreationEphemeral5mInputTokens,
        e1h: roundUsage?.cacheCreationEphemeral1hInputTokens,
      };
      if (tokenKeys.every((key) => reported[key] >= session.turnUsage[key])) {
        const remaining = zero();
        for (const key of tokenKeys)
          remaining[key] = Math.max(0, reported[key] - session.turnUsage[key]);
        if (reported.cacheCreationEphemeral5mInputTokens !== undefined)
          remaining.cacheCreationEphemeral5mInputTokens = Math.max(
            0,
            reported.cacheCreationEphemeral5mInputTokens -
              (session.turnUsage.cacheCreationEphemeral5mInputTokens ?? 0),
          );
        else if (priorBuckets.e5m !== undefined)
          remaining.cacheCreationEphemeral5mInputTokens = priorBuckets.e5m;
        if (reported.cacheCreationEphemeral1hInputTokens !== undefined)
          remaining.cacheCreationEphemeral1hInputTokens = Math.max(
            0,
            reported.cacheCreationEphemeral1hInputTokens -
              (session.turnUsage.cacheCreationEphemeral1hInputTokens ?? 0),
          );
        else if (priorBuckets.e1h !== undefined)
          remaining.cacheCreationEphemeral1hInputTokens = priorBuckets.e1h;
        if (reported.reasoningTokens !== undefined)
          remaining.reasoningTokens = Math.max(
            0,
            reported.reasoningTokens - (session.turnUsage.reasoningTokens ?? 0),
          );
        roundUsage = remaining;
      }
      if (reported.costUsd !== undefined) {
        roundUsage ??= zero();
        roundUsage.costUsd = Math.max(
          0,
          reported.costUsd - (session.lastCost ?? 0),
        );
        session.lastCost = reported.costUsd;
      }
      if (reported.modelUsage) {
        roundUsage ??= zero();
        roundUsage.modelUsage = structuredClone(reported.modelUsage);
      }
    }
    if (roundUsage) session.turnUsage = add(session.turnUsage, roundUsage);
    const model =
      [...round.messages.values()].reverse().find((msg) => msg.model)?.model ??
      terminal?.model ??
      round.request.model;
    round.channel.push({
      type: "round_end",
      roundId: round.request.roundId,
      reason,
      content,
      pendingToolCallIds:
        reason === "toolUse" ? [...round.proposals.keys()] : [],
      model,
      ...(roundUsage ? { usage: roundUsage } : {}),
      ...(callUsage.length ? { callUsage } : {}),
      ...(runtimeError ? { error: runtimeError } : {}),
    });
    round.channel.end();
    for (const id of round.messages.keys())
      if (id !== "result-fallback") session.projectedMessages.add(id);
    session.expected.push({
      role: "assistant",
      content,
      stopReason: reason,
      ...(runtimeError ? { errorMessage: runtimeError.message } : {}),
    });
    if (reason !== "toolUse" && !session.queuedSteering)
      session.turnId = undefined;
  };

  const decisions = new WeakMap<Session, NativeToolDecisions>();
  const nativeResults = new NativeResultWaiters();
  /**
   * Projected native calls settled outside the host round: allowed early (the
   * host acknowledges them in its next round) or denied by the host policy
   * after the host already had them.
   */
  const releasedNative = new Set<string>();
  /**
   * Per round: projected calls whose host policy decision is pending, and
   * projected calls the policy denied before the host saw them. Kept with the
   * round so nothing outlives it.
   */
  const policyState = new WeakMap<
    Round,
    { awaiting: Set<string>; dropped: Set<string> }
  >();
  const policyFor = (round: Round) => {
    let state = policyState.get(round);
    if (!state) {
      state = { awaiting: new Set(), dropped: new Set() };
      policyState.set(round, state);
    }
    return state;
  };
  /**
   * The host policy denied a call the normalizer already showed as a host
   * call. If the round hasn't been handed to the host yet, the call leaves the
   * round: Claude keeps the denial in its own history and the round goes on.
   * If the host already has it, it stays; the driver ignores its result.
   */
  const dropProjected = (session: Session, id: string): void => {
    const round = session.active;
    if (round) policyFor(round).awaiting.delete(id);
    if (round && !round.done && round.proposals.has(id)) {
      round.proposals.delete(id);
      clearTimeout(session.completedProposals.get(id)?.timer);
      session.completedProposals.delete(id);
      policyFor(round).dropped.add(id);
      nativeResults.forget(id);
      maybeParked(session, round);
      return;
    }
    // The host already has the call (a later call of a batch whose hook
    // arrived after the round ended): it is settled natively, not dispatched.
    if (session.completedProposals.has(id)) {
      clearTimeout(session.completedProposals.get(id)?.timer);
      releasedNative.add(id);
    }
  };
  const settlePolicy = (session: Session, id: string): void => {
    const round = session.active;
    if (!round) return;
    policyFor(round).awaiting.delete(id);
    maybeParked(session, round);
  };
  const nativeCallsOn = (session: Session) =>
    session.request.settings.nativeToolCalls === "host";
  const decisionsFor = (session: Session): NativeToolDecisions => {
    let pending = decisions.get(session);
    if (!pending) {
      pending = new NativeToolDecisions(
        options.nativeToolPolicy,
        (response, request) => {
          if (
            response.kind === "tool-use" &&
            response.decision.behavior === "deny"
          )
            dropProjected(session, request.toolUseId);
          else settlePolicy(session, request.toolUseId);
          track(session, session.driver.answerInteraction(response));
        },
      );
      decisions.set(session, pending);
    }
    return pending;
  };
  const track = (session: Session, operation: Promise<void>): void => {
    session.operations.add(operation);
    void operation
      .catch((cause: unknown) => {
        if (!session.closed) {
          session.failure = failure(cause);
          if (session.active)
            finish(session, session.active, "error", session.failure);
          void dispose(session).catch(() => {});
        }
      })
      .finally(() => session.operations.delete(operation));
  };

  const dispose = (session: Session): Promise<void> => {
    if (session.closing) return session.closing;
    session.closed = true;
    decisions.get(session)?.cancelAll();
    for (const id of session.parked.keys())
      nativeResults.fail(id, "Claude session closed");
    for (const id of session.completedProposals.keys())
      releasedNative.delete(id);
    session.active?.admissionStop?.abort();
    clearTimeout(session.queuedSteering?.timer);
    clearTimeout(session.continuation?.timer);
    for (const pending of session.parked.values()) clearTimeout(pending.timer);
    for (const proposal of session.completedProposals.values())
      clearTimeout(proposal.timer);
    session.completedProposals.clear();
    session.parked.clear();
    if (session.active && !session.active.done)
      finish(
        session,
        session.active,
        "aborted",
        error("aborted", "Claude session closed"),
      );
    session.closing = (async () => {
      await session.driver.close();
      await session.pump;
      await Promise.allSettled([...session.operations]);
    })();
    return session.closing;
  };

  const abort = (session: Session, round: Round, cause: RuntimeError): void => {
    if (round.done) return;
    round.admissionStop?.abort();
    session.invalidated ??= "abort";
    finish(
      session,
      round,
      cause.code === "aborted" ? "aborted" : "error",
      cause,
    );
    track(session, session.driver.interrupt(cause.message));
    void dispose(session).catch(() => {});
  };
  const reject = (session: Session, cause: RuntimeError): void => {
    if (session.active && !session.active.done)
      abort(session, session.active, cause);
    else {
      session.failure = cause;
      track(session, session.driver.interrupt(cause.message));
      void dispose(session).catch(() => {});
    }
  };

  const park = (session: Session, call: HostToolCall): void => {
    if (session.parked.has(call.id)) return;
    const timer = setTimeout(
      () => {
        if (!session.parked.has(call.id)) return;
        reject(session, error("timeout", `Host result missing for ${call.id}`));
      },
      (session.active?.request ?? session.request).settings.toolResultTimeoutMs,
    );
    session.parked.set(call.id, {
      call: copy(call) as HostToolCall,
      timer,
    });
  };

  const maybeParked = (session: Session, round: Round): void => {
    if (round.done || round.proposals.size === 0 || round.messages.size === 0)
      return;
    if (![...round.messages.values()].every((msg) => msg.ended)) return;
    // A projected call waiting on the host policy may still be denied and
    // dropped; don't show the batch to the host before it's decided.
    const awaiting = policyState.get(round)?.awaiting;
    if (awaiting && [...round.proposals.keys()].some((id) => awaiting.has(id)))
      return;
    if (
      [...round.proposals.keys()].every((id) =>
        session.completedProposals.has(id),
      ) &&
      [...round.proposals.keys()].some((id) => session.parked.has(id))
    )
      finish(session, round, "toolUse");
  };

  const splitSteering = (session: Session, round: Round): void => {
    if (
      !round.done &&
      session.queuedSteering?.accepted &&
      round.proposals.size === 0 &&
      session.parked.size === 0 &&
      round.messages.size > 0 &&
      [...round.messages.values()].every((msg) => msg.ended)
    )
      finish(session, round, "stop", undefined, round.deferredTerminal);
  };

  const startSteering = (session: Session, round: Round): void => {
    const source = round.request.activeSteering;
    if (
      !source ||
      options.driver.capabilities.steering !== "active-queue" ||
      round.done
    )
      return;
    const stop = new AbortController();
    const admissionStop = new AbortController();
    round.steeringStop = stop;
    round.admissionStop = admissionStop;
    round.steeringPump = (async () => {
      let claim:
        | import("../contracts/index.js").ActiveSteeringClaim
        | undefined;
      let sent = false;
      try {
        while (!claim && !stop.signal.aborted) {
          await untilStopped(source.wait(stop.signal), stop.signal);
          if (stop.signal.aborted) return;
          claim = await untilStopped(
            source.claim(stop.signal),
            stop.signal,
            (late) => late?.reject(),
          );
          if (!claim)
            await untilStopped(
              new Promise<void>((resolve) => setTimeout(resolve, 10)),
              stop.signal,
            );
        }
        if (!claim) return;
        if (
          stop.signal.aborted ||
          round.done ||
          session.queuedSteering ||
          session.parked.size ||
          round.proposals.size
        ) {
          claim.reject();
          claim = undefined;
          return;
        }
        if (
          !Array.isArray(claim.contents) ||
          !claim.contents.length ||
          claim.contents.some(
            (content) =>
              !Array.isArray(content) ||
              !content.length ||
              content.some(
                (part) =>
                  !part ||
                  (part.type === "text"
                    ? typeof part.text !== "string"
                    : part.type !== "image" ||
                      typeof part.data !== "string" ||
                      typeof part.mimeType !== "string"),
              ),
          )
        ) {
          claim.reject();
          claim = undefined;
          return;
        }
        const queued: QueuedSteering = {
          contents: structuredClone(claim.contents),
          commandId: randomUUID(),
          accepted: false,
          started: false,
        };
        session.queuedSteering = queued;
        sent = true;
        const admissionTimer = setTimeout(
          () =>
            admissionStop.abort(
              error(
                "timeout",
                "Claude didn't acknowledge active steering admission",
              ),
            ),
          round.request.settings.toolResultTimeoutMs,
        );
        let submitted: boolean | undefined;
        try {
          submitted = await untilStopped(
            session.driver
              .submitPrompt({
                turnId: session.turnId!,
                content: queued.contents.flat(),
                priority: "next",
                steering: "active-queue",
                commandId: queued.commandId,
              })
              .then(() => true),
            admissionStop.signal,
          );
        } finally {
          clearTimeout(admissionTimer);
        }
        if (
          !submitted &&
          (!queued.accepted || session.closed || session.invalidated)
        )
          throw (
            admissionStop.signal.reason ??
            error("aborted", "Active steering admission was interrupted")
          );
        queued.accepted = true;
        claim.accept();
        claim = undefined;
        if (!queued.started)
          queued.timer = setTimeout(() => {
            reject(
              session,
              error("timeout", "Claude didn't start admitted steering"),
            );
          }, round.request.settings.toolResultTimeoutMs);
        splitSteering(session, round);
        if (round.deferredTerminal && !round.done)
          finish(session, round, "stop", undefined, round.deferredTerminal);
      } catch (cause) {
        claim?.reject();
        if (sent) session.invalidated = "abort";
        if (!stop.signal.aborted || sent) {
          session.failure = failure(cause, "protocol");
          reject(session, session.failure);
        }
      }
    })();
  };
  const propose = (
    session: Session,
    round: Round,
    call: HostToolCall,
    dispatchReady = false,
  ): boolean => {
    if (round.done || policyState.get(round)?.dropped.has(call.id))
      return false;
    if (
      !call.id ||
      !(
        round.request.tools.some((tool) => tool.name === call.name) ||
        projectedNativeName(round.request.settings, call.name)
      )
    ) {
      abort(
        session,
        round,
        error(
          "tool-correlation",
          "Host tool call lacks an authoritative ID or effective tool",
        ),
      );
      return false;
    }
    const prior = round.proposals.get(call.id);
    if (prior && prior.name !== call.name) {
      abort(
        session,
        round,
        error("tool-correlation", `Conflicting host call ${call.id}`),
      );
      return false;
    }
    round.proposals.set(call.id, {
      ...call,
      arguments: structuredClone(call.arguments),
    });
    if (dispatchReady) {
      const completed = session.completedProposals.get(call.id),
        parked = session.parked.get(call.id);
      if (
        (completed && digest(completed.call) !== digest(call)) ||
        (parked && digest(parked.call) !== digest(call))
      ) {
        abort(
          session,
          round,
          error(
            "tool-correlation",
            "Completed host proposal conflicts with actual MCP metadata",
          ),
        );
        return false;
      }
      if (!completed) {
        const proposal: CompletedProposal = {
          call: copy(call) as HostToolCall,
          dispatched: Boolean(parked),
          released: false,
          resultForwarded: false,
        };
        session.completedProposals.set(call.id, proposal);
        // Native execution may release a serialized dispatcher one call at a
        // time. This deadline survives host round completion and early results.
        if (!parked)
          proposal.timer = setTimeout(() => {
            if (session.closed || proposal.dispatched) return;
            reject(session, {
              ...error(
                "timeout",
                "Proposed host calls didn't all reach parked MCP handlers",
              ),
              details: {
                toolCallId: call.id.slice(0, 128),
                toolName: call.name.slice(0, 128),
                phase: "mcp-park",
              },
            });
          }, round.request.settings.toolResultTimeoutMs);
      }
    }
    return true;
  };
  const delta = (
    session: Session,
    round: Round,
    msg: Message,
    index: number,
    change: ContentDelta,
  ): void => {
    const block = msg.blocks.get(index);
    if (!block) {
      abort(
        session,
        round,
        error("protocol", "Content delta lacks a started block"),
      );
      return;
    }
    if (change.kind === "text" && block.type === "text")
      block.text += change.text;
    else if (change.kind === "thinking" && block.type === "thinking")
      block.thinking += change.thinking;
    else if (change.kind === "signature" && block.type === "thinking")
      block.signature = (block.signature ?? "") + change.signature;
    else if (change.kind === "tool-input" && block.type === "tool_call")
      msg.partialJson.set(
        index,
        (msg.partialJson.get(index) ?? "") + change.partialJson,
      );
  };

  const traced = (
    session: Session,
    round: Round,
    event: ClaudeDriverEvent,
  ): ClaudeDriverEvent => {
    if (
      event.type !== "observation" ||
      event.family !== "diagnostic" ||
      ![
        "core-message-start",
        "core-message-stop",
        "core-assistant-snapshot",
        "host-mcp-park",
      ].includes(event.subtype)
    )
      return event;
    const safeId = (id: string): string =>
      error("runtime", id).message.slice(0, 128);
    const ids = (values: Iterable<string>): string[] =>
      [...values].slice(0, 32).map(safeId);
    return {
      ...event,
      data: {
        ...event.data,
        runtimeBoundary: {
          roundDone: round.done,
          messageCount: round.messages.size,
          messages: [...round.messages.values()].slice(0, 32).map((msg) => ({
            messageId: safeId(msg.id),
            ended: msg.ended,
            blockCount: msg.blocks.size,
            toolCallIds: ids(
              [...msg.blocks.values()].flatMap((block) =>
                block.type === "tool_call" ? [block.id] : [],
              ),
            ),
          })),
          unendedMessageIds: ids(
            [...round.messages.values()]
              .filter((msg) => !msg.ended)
              .map((msg) => msg.id),
          ),
          proposalCount: round.proposals.size,
          proposalIds: ids(round.proposals.keys()),
          unparkedProposalIds: ids(
            [...round.proposals.keys()].filter((id) => !session.parked.has(id)),
          ),
          parkedCount: session.parked.size,
          parkedIds: ids(session.parked.keys()),
          deliveredCount: session.delivered.size,
          deliveredIds: ids(session.delivered.keys()),
        },
      },
    };
  };

  const handle = (
    session: Session,
    event: ClaudeDriverEvent,
    replay = false,
  ): void => {
    if (session.closed) return;
    if (event.sequence <= session.sequence) return;
    session.sequence = event.sequence;
    const child = Boolean(
      event.attribution.parentToolUseId || event.attribution.agentId,
    );
    if (
      !child &&
      event.type === "observation" &&
      event.subtype === "steering-admission"
    ) {
      for (const queued of [session.queuedSteering, session.continuation])
        if (queued?.commandId === event.data.commandId) {
          if (event.data.state === "started") {
            queued.started = true;
            clearTimeout(queued.timer);
          } else if (event.data.state === "queued") {
            queued.accepted = true;
            if (session.active) {
              splitSteering(session, session.active);
              if (session.active.deferredTerminal && !session.active.done)
                finish(
                  session,
                  session.active,
                  "stop",
                  undefined,
                  session.active.deferredTerminal,
                );
            }
          }
        }
    }
    if (!child && event.type === "turn_end") {
      const queued = session.queuedSteering ?? session.continuation;
      if (queued && event.status === "success") {
        if (event.commandIds?.includes(queued.commandId)) {
          queued.started = true;
          clearTimeout(queued.timer);
        }
        const original = event.commandIds?.length
          ? !event.commandIds.includes(queued.commandId)
          : !queued.started;
        if (original) {
          const current = session.active;
          if (current && !current.done && session.queuedSteering) {
            current.deferredTerminal = event;
            if (queued.accepted)
              finish(session, current, "stop", undefined, event);
          }
          return;
        }
      }
    }
    if (event.type === "initialized" && !child) {
      if (
        session.identity.claudeSessionId &&
        session.identity.claudeSessionId !== event.claudeSessionId
      ) {
        session.failure = error(
          "history",
          "Claude initialization replaced the resident session identity",
        );
        if (session.active) abort(session, session.active, session.failure);
        return;
      }
      session.identity.claudeSessionId = event.claudeSessionId;
    }
    if (event.type === "host_tool_request" && !child) {
      const completed = session.completedProposals.get(event.call.id);
      if (completed) {
        if (
          digest(completed.call) !== digest(event.call) ||
          (completed.dispatched && session.delivered.has(event.call.id))
        ) {
          reject(
            session,
            error(
              "tool-correlation",
              "Late MCP dispatch conflicts with the completed host proposal",
            ),
          );
          return;
        }
        completed.dispatched = true;
        clearTimeout(completed.timer);
        if (completed.released) {
          const result = session.delivered.get(event.call.id);
          if (result && !completed.resultForwarded) {
            completed.resultForwarded = true;
            track(session, session.driver.deliverToolResults([result]));
          } else if (!result) park(session, event.call);
          return;
        }
      } else if (session.delivered.has(event.call.id)) {
        reject(
          session,
          error(
            "tool-correlation",
            "Unknown late MCP dispatch lacks a completed host proposal",
          ),
        );
        return;
      }
    }
    if (event.type === "interaction_cancel") {
      const cancelled = decisions.get(session)?.cancel(event.requestId);
      if (cancelled) dropProjected(session, cancelled.toolUseId);
    }
    if (event.type === "native_tool_use" && !child && nativeCallsOn(session))
      nativeResults.expect(event.call.id);
    if (event.type === "native_tool_result")
      nativeResults.resolve(event.toolUseId, {
        toolCallId: event.toolUseId,
        toolName: "",
        content: event.content,
        isError: event.isError,
      });
    if (event.type === "interaction_request" && !replay) {
      if (
        !event.request.requestId ||
        (event.request.kind === "permission" && !event.request.toolUseId)
      ) {
        const cause = error(
          "tool-correlation",
          "Interaction lacks authoritative request/tool IDs",
        );
        if (session.active) abort(session, session.active, cause);
        else {
          session.failure = cause;
          void dispose(session).catch(() => {});
        }
        return;
      }
      const round = session.active?.request ?? session.request;
      if (event.request.kind === "tool-use") {
        if (
          event.request.owner === "claude" &&
          projectedNativeName(
            round.settings,
            nativeToolCallName(event.request.toolName),
          )
        )
          if (session.active)
            policyFor(session.active).awaiting.add(event.request.toolUseId);
        decisionsFor(session).start(event.request, round);
      } else
        track(
          session,
          session.driver.answerInteraction(permission(event.request, round)),
        );
    }
    if (
      !child &&
      "messageId" in event &&
      session.projectedMessages.has(event.messageId)
    )
      return;
    const round = session.active;
    if (!round || round.done) {
      if (event.type === "session_error") session.failure = event.error;
      if (event.type === "session_closed")
        session.failure = error(
          event.reason === "aborted" ? "aborted" : "closed",
          `Claude session ${event.reason}`,
        );
      if (event.type === "session_error" || event.type === "session_closed") {
        void dispose(session).catch(() => {});
        return;
      }
      if (event.type === "turn_end") {
        const awaitingAck =
          !child &&
          [...session.parked.keys()].some((id) => releasedNative.has(id));
        if (
          !child &&
          !awaitingAck &&
          (session.parked.size ||
            [...session.completedProposals.values()].some(
              (proposal) =>
                !releasedNative.has(proposal.call.id) &&
                (!proposal.dispatched ||
                  !session.delivered.has(proposal.call.id)),
            ))
        ) {
          session.failure = error(
            "tool-correlation",
            "Claude turn ended while host calls remained parked",
          );
          void dispose(session).catch(() => {});
        }
        if ((session.queuedSteering || awaitingAck) && !child) {
          if (session.backlog.length >= 256)
            reject(
              session,
              error(
                "protocol",
                "Claude continuation exceeded the resident event backlog",
              ),
            );
          else session.backlog.push(event);
        }
        return;
      }
      if (
        !session.turnId &&
        [
          "message_start",
          "content_start",
          "content_delta",
          "content_end",
          "assistant_snapshot",
          "message_end",
          "host_tool_request",
        ].includes(event.type)
      )
        return;
      if (session.backlog.length >= 256)
        reject(
          session,
          error(
            "protocol",
            "Claude continuation exceeded the resident event backlog",
          ),
        );
      else session.backlog.push(event);
      return;
    }
    if (child) {
      if (event.type === "host_tool_request")
        track(
          session,
          session.driver.deliverToolResults([
            {
              toolCallId: event.call.id,
              toolName: event.call.name,
              content: [
                {
                  type: "text",
                  text: "Host tools aren't exposed to Claude subagents",
                },
              ],
              isError: true,
            },
          ]),
        );
      if (
        round.request.settings.forwardSubagentText ||
        event.type === "observation" ||
        event.type === "native_tool_use" ||
        event.type === "native_tool_result"
      )
        round.channel.push({
          type: "driver_event",
          roundId: round.request.roundId,
          event,
        });
      return;
    }
    if (
      event.type === "host_tool_request" &&
      session.parked.has(event.call.id)
    ) {
      if (
        digest(session.parked.get(event.call.id)?.call) !== digest(event.call)
      )
        abort(
          session,
          round,
          error("tool-correlation", `Conflicting parked call ${event.call.id}`),
        );
      return;
    }
    round.channel.push({
      type: "driver_event",
      roundId: round.request.roundId,
      event: traced(session, round, event),
    });
    switch (event.type) {
      case "message_start": {
        const msg = message(round, event.messageId);
        msg.model = event.model;
        if (event.usage) msg.usage = event.usage;
        break;
      }
      case "content_start": {
        const msg = message(round, event.messageId);
        if (!msg.blocks.has(event.index))
          msg.blocks.set(event.index, copy(event.content));
        if (event.content.type === "tool_call")
          propose(session, round, event.content);
        break;
      }
      case "content_delta":
        delta(
          session,
          round,
          message(round, event.messageId),
          event.index,
          event.delta,
        );
        break;
      case "content_end": {
        const msg = message(round, event.messageId),
          block = msg.blocks.get(event.index),
          partial = msg.partialJson.get(event.index);
        if (block?.type === "tool_call" && partial) {
          try {
            const args: unknown = JSON.parse(partial);
            if (!args || typeof args !== "object" || Array.isArray(args))
              throw new Error("Tool input must be an object");
            block.arguments = args as HostToolCall["arguments"];
            propose(session, round, block);
          } catch {
            abort(
              session,
              round,
              error("protocol", "Malformed streamed host tool arguments"),
            );
          }
        }
        break;
      }
      case "assistant_snapshot": {
        const msg = message(round, event.messageId);
        if (event.snapshotId && msg.snapshotIds.has(event.snapshotId)) break;
        if (event.snapshotId) msg.snapshotIds.add(event.snapshotId);
        for (const id of event.supersedes ?? []) {
          for (const [messageId, prior] of round.messages) {
            const positions = prior.snapshotIndexes.get(id);
            if (!positions) continue;
            for (const index of positions) {
              const old = prior.blocks.get(index);
              if (old?.type === "tool_call") {
                if (session.parked.has(old.id)) {
                  abort(
                    session,
                    round,
                    error(
                      "tool-correlation",
                      "Claude retracted a parked host call",
                    ),
                  );
                  return;
                }
                round.proposals.delete(old.id);
                clearTimeout(session.completedProposals.get(old.id)?.timer);
                session.completedProposals.delete(old.id);
              }
              prior.blocks.delete(index);
            }
            prior.snapshotIndexes.delete(id);
            if (prior.blocks.size === 0 && messageId !== event.messageId)
              round.messages.delete(messageId);
          }
        }
        if (event.snapshotId)
          msg.snapshotIndexes.set(
            event.snapshotId,
            event.contentIndexes ?? event.content.map((_, index) => index),
          );
        event.content.forEach((content, index) => {
          const position = event.contentIndexes?.[index] ?? index;
          msg.blocks.set(position, copy(content));
          if (content.type === "tool_call")
            propose(session, round, content, msg.ended);
        });
        if (event.model) msg.model = event.model;
        if (event.usage) msg.usage = event.usage;
        break;
      }
      case "message_end": {
        const msg = message(round, event.messageId);
        msg.ended = true;
        msg.stopReason = event.stopReason;
        if (event.usage) msg.usage = event.usage;
        for (const content of msg.blocks.values())
          if (content.type === "tool_call")
            propose(session, round, content, true);
        maybeParked(session, round);
        splitSteering(session, round);
        break;
      }
      case "host_tool_request": {
        if (session.delivered.has(event.call.id)) {
          abort(
            session,
            round,
            error(
              "tool-correlation",
              "Already completed host call was parked again",
            ),
          );
          break;
        }
        if (!propose(session, round, event.call)) break;
        park(session, event.call);
        maybeParked(session, round);
        break;
      }
      case "turn_end": {
        if (
          [...session.completedProposals.values()].some(
            (proposal) =>
              !releasedNative.has(proposal.call.id) &&
              (!proposal.dispatched ||
                !session.delivered.has(proposal.call.id)),
          )
        ) {
          abort(
            session,
            round,
            error(
              "tool-correlation",
              "Claude turn ended before all host proposals were dispatched and settled",
            ),
          );
          break;
        }
        if (
          round.proposals.size &&
          [...round.proposals.keys()].some((id) => !session.delivered.has(id))
        ) {
          abort(
            session,
            round,
            error(
              "tool-correlation",
              "Claude turn ended with unresolved host calls",
            ),
          );
          break;
        }
        if (!round.messages.size && event.resultText)
          message(round, "result-fallback").blocks.set(0, {
            type: "text",
            text: event.resultText,
          });
        const reason =
          event.status === "aborted"
            ? "aborted"
            : event.isError || event.status === "error"
              ? "error"
              : [...round.messages.values()].some(
                    (msg) => msg.stopReason === "max_tokens",
                  )
                ? "length"
                : "stop";
        finish(session, round, reason, event.error, event);
        if (!session.queuedSteering) {
          clearTimeout(session.continuation?.timer);
          session.continuation = undefined;
        }
        if (reason === "error" || reason === "aborted") {
          session.invalidated ??= "abort";
          void dispose(session).catch(() => {});
        }
        break;
      }
      case "session_error":
        session.failure = event.error;
        abort(session, round, event.error);
        break;
      case "session_closed":
        abort(
          session,
          round,
          error(
            event.reason === "aborted" ? "aborted" : "transport",
            `Claude session ${event.reason} before turn completion`,
          ),
        );
        break;
      case "observation":
        if (event.family === "reset") {
          session.invalidated = "reset";
          abort(
            session,
            round,
            error("history", "Claude reset invalidated active host history"),
          );
        }
        break;
      default:
        break;
    }
  };

  const pump = async (session: Session): Promise<void> => {
    try {
      for await (const event of session.driver.events) handle(session, event);
      if (!session.closed) {
        session.failure = error(
          "transport",
          "Claude event stream ended before session close",
        );
        if (session.active && !session.active.done)
          finish(session, session.active, "error", session.failure);
        void dispose(session).catch(() => {});
      }
    } catch (cause) {
      session.failure = failure(cause, "transport");
      if (session.active)
        finish(session, session.active, "error", session.failure);
      void dispose(session).catch(() => {});
    }
  };

  const open = async (
    request: HostRoundRequest,
    next: SessionIdentity,
    resume: DriverSessionRequest["resume"],
  ): Promise<Session> => {
    const driver = await options.driver.openSession({
      identity: next,
      resume,
      model: request.model,
      systemPrompt: request.systemPrompt,
      tools: request.tools,
      settings: gateSettings(
        effectiveSettings(request.settings),
        Boolean(options.nativeToolPolicy),
      ),
      auth: request.auth,
    });
    const session: Session = {
      identity: next,
      driver,
      request,
      expected: [],
      backlog: [],
      parked: new Map(),
      delivered: new Map(),
      completedProposals: new Map(),
      projectedMessages: new Set(),
      turnUsage: zero(),
      sequence: 0,
      closed: false,
      pump: Promise.resolve(),
      operations: new Set(),
    };
    sessions.set(request.session.sessionId, session);
    session.pump = pump(session);
    return session;
  };

  const acquireSession = async (
    request: HostRoundRequest,
  ): Promise<{
    session: Session;
    rebuilt: boolean;
    continuation?: boolean;
  }> => {
    const key = request.session.sessionId;
    const inFlight = opening.get(key);
    if (inFlight) return { session: await inFlight, rebuilt: true };
    const previous = sessions.get(key);
    if (previous?.active && !previous.active.done)
      throw new Error("Another host round already owns this session");
    let history = precedingHistory(request);
    const queued = previous?.queuedSteering;
    if (queued) {
      const suffix = request.transcript.slice(-queued.contents.length);
      if (
        !queued.accepted ||
        suffix.length !== queued.contents.length ||
        suffix.some(
          (entry, index) =>
            entry.role !== "user" ||
            digest(entry.content) !== digest(queued.contents[index]),
        )
      ) {
        previous.invalidated = "abort";
        await dispose(previous);
        throw error(
          "history",
          "Host continuation doesn't acknowledge accepted steering in queue order",
        );
      }
      history = request.transcript.slice(0, -queued.contents.length);
    }
    const incomingResults =
      request.input.kind === "tool-results"
        ? [
            ...new Map(
              request.input.results.map((result) => [
                result.toolCallId,
                result,
              ]),
            ).values(),
          ]
        : [];
    if (previous?.failure && request.input.kind === "tool-results")
      throw previous.failure;
    const seen = new Map<string, HostToolResult>();
    const argumentRevisions = new Map<string, HostToolCall>();
    for (const result of request.input.kind === "tool-results"
      ? request.input.results
      : []) {
      if (!result.toolCallId || !result.toolName)
        throw error(
          "tool-correlation",
          "Tool result lacks authoritative ID/name",
        );
      const duplicate =
        seen.get(result.toolCallId) ??
        previous?.delivered.get(result.toolCallId);
      if (duplicate && digest(duplicate) !== digest(result))
        throw error(
          "tool-correlation",
          `Conflicting duplicate result ${result.toolCallId}`,
        );
      seen.set(result.toolCallId, result);
      if (previous && !previous.closed && !duplicate) {
        const pending = previous.completedProposals.get(result.toolCallId);
        if (!pending || pending.call.name !== result.toolName)
          throw error(
            "tool-correlation",
            `Uncorrelated host result ${result.toolCallId}`,
          );
        if (pending.released)
          argumentRevisions.set(result.toolCallId, pending.call);
      }
    }
    const appendedResults = incomingResults.filter(
      (result) =>
        !history.some(
          (entry) =>
            entry.role === "tool_result" &&
            entry.toolCallId === result.toolCallId,
        ),
    );
    const candidateExpected = previous
      ? [
          ...previous.expected,
          ...incomingResults
            .filter(
              (result) =>
                ![
                  ...previous.expected,
                  ...previous.identity.history.messages,
                ].some(
                  (entry) =>
                    entry.role === "tool_result" &&
                    entry.toolCallId === result.toolCallId,
                ),
            )
            .map(
              (result): TranscriptMessage => ({
                role: "tool_result",
                ...result,
              }),
            ),
        ]
      : [];
    const next = identity(request, options.driver.kind, history);
    const append = previous
      ? history.slice(previous.identity.history.messages.length)
      : [];
    const remaining = reconcile(candidateExpected, append, argumentRevisions);
    const unrecorded = new Set(
      appendedResults.map((result) => result.toolCallId),
    );
    const matches =
      remaining !== undefined &&
      remaining.every(
        (entry) =>
          entry.role === "tool_result" && unrecorded.has(entry.toolCallId),
      );
    const acknowledgedHistory = matches
      ? append.map(messageDigest)
      : ["unacknowledged-history"];
    const resume = resolveResumePlan(previous?.identity, next, {
      residentSessionId:
        previous &&
        !previous.closed &&
        options.driver.capabilities.residentSessions
          ? previous.identity.claudeSessionId
          : undefined,
      invalidated: invalidated.get(key) ?? previous?.invalidated,
      acknowledgedAppendDigests: acknowledgedHistory,
    });
    if (previous && resume.mode === "resident") {
      previous.identity = {
        ...next,
        claudeSessionId: previous.identity.claudeSessionId,
      };
      previous.expected = remaining ?? [];
      previous.request = request;
      if (queued) {
        clearTimeout(queued.timer);
        previous.expected.push(
          ...queued.contents.map(
            (content): TranscriptMessage => ({ role: "user", content }),
          ),
        );
        previous.queuedSteering = undefined;
        previous.continuation = queued;
        if (!queued.started)
          queued.timer = setTimeout(
            () =>
              reject(
                previous,
                error("timeout", "Claude didn't start admitted steering"),
              ),
            request.settings.toolResultTimeoutMs,
          );
      }
      return {
        session: previous,
        rebuilt: false,
        continuation: Boolean(queued),
      };
    }
    if (queued && previous) {
      previous.invalidated = "abort";
      await dispose(previous);
      throw error(
        "history",
        "Accepted steering requires its original resident session and matching history",
      );
    }
    if (previous) await dispose(previous);
    if (request.input.kind === "tool-results") {
      history = [
        ...history,
        ...appendedResults.map(
          (result): TranscriptMessage => ({ role: "tool_result", ...result }),
        ),
      ];
    }
    const fresh = identity(request, options.driver.kind, history);
    const freshResume =
      resume.mode === "resident" || resume.mode === "resume"
        ? resolveResumePlan(undefined, fresh, {})
        : fresh.history.messages.length
          ? {
              mode: "replay" as const,
              restoration: "user-history-replay" as const,
              replayTranscript: fresh.history.messages,
              reason: resume.reason,
            }
          : {
              mode: "fresh" as const,
              restoration: "none" as const,
              reason: resume.reason,
            };
    const promise = open(request, fresh, freshResume);
    opening.set(key, promise);
    try {
      const session = await promise;
      invalidated.delete(key);
      return { session, rebuilt: true };
    } finally {
      opening.delete(key);
    }
  };

  const acquire = (
    request: HostRoundRequest,
  ): Promise<{
    session: Session;
    rebuilt: boolean;
    continuation?: boolean;
  }> => {
    const key = request.session.sessionId;
    const pending = acquiring.get(key);
    if (pending)
      return Promise.reject(
        error(
          "protocol",
          "Another host round already owns this session acquisition",
        ),
      );
    const operation = acquireSession(request);
    acquiring.set(key, operation);
    void operation
      .finally(() => {
        if (acquiring.get(key) === operation) acquiring.delete(key);
      })
      .catch(() => {});
    return operation;
  };

  const runtime: ClaudeRuntime = {
    async releaseNativeToolCall(toolUseId, signal) {
      if (!nativeResults.isProjected(toolUseId))
        throw new Error(`No projected native call ${toolUseId} is waiting`);
      // Claude may hold a later call of a batch until an earlier host result
      // arrives, which the host only sends in its next round. Wait briefly for
      // the hook; otherwise the call is allowed when that round delivers the
      // host's result, and Claude's own result follows in the conversation.
      const deadline = Date.now() + NATIVE_PARK_GRACE_MS;
      for (;;) {
        for (const session of sessions.values()) {
          const parked = session.parked.get(toolUseId);
          if (!parked) continue;
          const result = nativeResults.wait(toolUseId, signal);
          releasedNative.add(toolUseId);
          await session.driver.deliverToolResults([
            {
              toolCallId: toolUseId,
              toolName: parked.call.name,
              content: [{ type: "text", text: "Allowed by the host" }],
              isError: false,
            },
          ]);
          return { ...(await result), toolName: parked.call.name };
        }
        if (signal?.aborted) throw new Error("Native tool release was aborted");
        if (Date.now() >= deadline)
          return {
            toolCallId: toolUseId,
            toolName: "",
            content: [
              {
                type: "text",
                text: "Allowed. Claude runs this call after the earlier calls in its batch; its result follows in the conversation.",
              },
            ],
            isError: false,
          };
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    async *streamRound(request): AsyncGenerator<ClaudeRoundEvent> {
      let session: Session | undefined, round: Round | undefined;
      try {
        if (closed) throw error("closed", "Claude runtime is closed");
        if (
          options.driver.capabilities.contractVersion !== 1 ||
          options.driver.capabilities.driver !== options.driver.kind
        )
          throw error(
            "unsupported",
            "Selected driver has an incompatible contract",
          );
        if (
          request.input.kind === "tool-results" &&
          request.input.steering?.length &&
          options.driver.capabilities.steering === "unsupported"
        ) {
          // Reject before replay can turn steering into another submitted prompt.
          const pending = opening.get(request.session.sessionId);
          const resident = pending
            ? await pending
            : sessions.get(request.session.sessionId);
          if (resident) {
            resident.invalidated = "reset";
            await dispose(resident);
          }
          throw error(
            "unsupported",
            "Selected driver doesn't support steering",
          );
        }
        if (
          request.settings.forwardSubagentText &&
          !options.driver.capabilities.forwardSubagentText
        )
          throw error(
            "unsupported",
            "Selected driver doesn't support subagent text forwarding",
          );
        if (
          !request.session.sessionId ||
          !request.roundId ||
          !Number.isFinite(request.settings.toolResultTimeoutMs) ||
          request.settings.toolResultTimeoutMs <= 0
        )
          throw new Error(
            "Round requires identity and a positive tool-result timeout",
          );
        const acquired = await acquire(request);
        session = acquired.session;
        if (session.active && !session.active.done)
          throw new Error("Another host round already owns this session");
        if (closed || session.closed)
          throw error("closed", "Claude runtime/session closed while opening");
        let settle = () => {};
        const finished = new Promise<void>((resolve) => {
          settle = resolve;
        });
        round = {
          request,
          channel: new Channel(),
          messages: new Map(),
          proposals: new Map(),
          done: false,
          finished,
          settle,
        };
        session.active = round;
        const owned = session,
          subscribed = round;
        round.abort = () =>
          abort(owned, subscribed, error("aborted", "Host round aborted"));
        request.signal?.addEventListener("abort", round.abort, { once: true });
        if (request.signal?.aborted) round.abort();
        // Backlog was already sequenced by the continuous pump. Re-dispatch its
        // relevant state through this subscription without pumping twice.
        const backlog = session.backlog.splice(0);
        const lastSequence = session.sequence;
        for (const event of backlog) {
          session.sequence = event.sequence - 1;
          handle(session, event, true);
        }
        session.sequence = lastSequence;
        if (!round.done) {
          if (session.failure) finish(session, round, "error", session.failure);
          else if (
            (request.input.kind === "prompt" || acquired.rebuilt) &&
            !acquired.continuation
          ) {
            if (
              request.input.kind === "prompt" &&
              (session.parked.size ||
                [...session.completedProposals.values()].some(
                  (proposal) =>
                    !proposal.dispatched ||
                    !owned.delivered.has(proposal.call.id),
                ))
            )
              throw new Error(
                "Host tool results must settle before a new prompt",
              );
            session.turnId = request.roundId;
            session.turnUsage = zero();
            session.delivered.clear();
            session.completedProposals.clear();
            const input = currentPrompt(request) ?? [
              {
                type: "text" as const,
                text: "Continue the conversation using the supplied host tool results.",
              },
            ];
            session.expected.push(
              ...(currentPrompt(request)
                ? currentPromptMessages(request)
                : [{ role: "user" as const, content: input }]),
            );
            await Promise.race([
              session.driver.submitPrompt({
                turnId: session.turnId,
                content: input,
              }),
              round.finished,
            ]);
          } else if (request.input.kind === "tool-results") {
            const unique = new Map<string, HostToolResult>();
            for (const result of request.input.results) {
              const prior =
                session.delivered.get(result.toolCallId) ??
                unique.get(result.toolCallId);
              if (prior) {
                if (digest(prior) !== digest(result))
                  throw new Error(
                    `Conflicting duplicate result ${result.toolCallId}`,
                  );
                continue;
              }
              const pending = session.completedProposals.get(result.toolCallId);
              if (
                !pending ||
                !result.toolCallId ||
                result.toolName !== pending.call.name
              )
                throw new Error(
                  `Uncorrelated host result ${result.toolCallId}`,
                );
              unique.set(result.toolCallId, result);
            }
            if (
              request.input.steering?.length &&
              options.driver.capabilities.steering === "unsupported"
            )
              throw new Error("Selected driver doesn't support steering");
            for (const result of unique.values()) {
              clearTimeout(session.parked.get(result.toolCallId)?.timer);
              session.parked.delete(result.toolCallId);
              session.delivered.set(result.toolCallId, result);
              // The host acknowledged this call: drop native bookkeeping.
              releasedNative.delete(result.toolCallId);
              nativeResults.forget(result.toolCallId);
            }
            if (
              request.input.steering?.length &&
              !round.done &&
              !acquired.continuation
            ) {
              if (request.input.steeringMessages) {
                // Results and notifications can interleave in native history.
                // Their whole pending suffix is acknowledged by the next round.
                const resultIds = new Set(
                  request.input.results.map((result) => result.toolCallId),
                );
                session.expected = session.expected.filter(
                  (message) =>
                    message.role !== "tool_result" ||
                    !resultIds.has(message.toolCallId),
                );
                const boundary =
                  request.transcript.findLastIndex(
                    (message) => message.role === "assistant",
                  ) + 1;
                session.expected.push(...request.transcript.slice(boundary));
              } else session.expected.push(...currentPromptMessages(request));
              await Promise.race([
                session.driver.submitPrompt({
                  turnId: session.turnId ?? request.roundId,
                  content: request.input.steering,
                  // `now` aborts running MCP calls in the pinned Claude CLI.
                  priority: "next",
                  steering: "tool-boundary",
                }),
                round.finished,
              ]);
            }
            if (!round.done) {
              const attested = [...unique.values()].filter((result) => {
                const proposal = owned.completedProposals.get(
                  result.toolCallId,
                );
                if (!proposal?.dispatched || proposal.resultForwarded)
                  return false;
                proposal.resultForwarded = true;
                return true;
              });
              await Promise.race([
                session.driver.deliverToolResults(attested),
                round.finished,
              ]);
            }
          }
        }
        if (!round.done) startSteering(session, round);
        for await (const event of round.channel) {
          if (event.type === "round_end") {
            await round.steeringPump;
            if (
              session.failure &&
              session.invalidated &&
              event.reason !== "aborted" &&
              event.reason !== "error"
            ) {
              yield {
                ...event,
                reason: "error",
                pendingToolCallIds: [],
                error: session.failure,
              };
              continue;
            }
          }
          yield event;
        }
      } catch (cause) {
        const runtimeError = failure(cause, "protocol");
        if (session && round) {
          if (!round.done) abort(session, round, runtimeError);
          for await (const event of round.channel) yield event;
        } else if (!round?.done)
          yield {
            type: "round_end",
            roundId: request.roundId,
            reason: "error",
            content: [],
            pendingToolCallIds: [],
            error: runtimeError,
          };
      } finally {
        if (session && round) {
          if (!round.done)
            abort(
              session,
              round,
              error("aborted", "Host round subscription ended"),
            );
          request.signal?.removeEventListener(
            "abort",
            round.abort as EventListener,
          );
          if (session.active === round) session.active = undefined;
          await round.steeringPump;
        }
      }
    },
    async invalidate(
      host: HostSessionIdentity,
      reason: HistoryInvalidationReason,
    ): Promise<void> {
      invalidated.set(host.sessionId, reason);
      const pending = acquiring.get(host.sessionId);
      const session = pending
        ? (await pending).session
        : sessions.get(host.sessionId);
      if (session) {
        session.invalidated = reason;
        await dispose(session);
      }
    },
    async close(sessionId: string): Promise<void> {
      const pending = acquiring.get(sessionId);
      const session = pending
        ? (await pending).session
        : sessions.get(sessionId);
      if (session) await dispose(session);
    },
    async closeAll(): Promise<void> {
      closed = true;
      await Promise.allSettled([...acquiring.values(), ...opening.values()]);
      await Promise.all([...sessions.values()].map(dispose));
      sessions.clear();
    },
  };
  nativeBookkeeping.set(
    runtime,
    () => releasedNative.size + nativeResults.size,
  );
  return runtime;
}
