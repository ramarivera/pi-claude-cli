import {
  type CallUsage,
  type ClaudeDriverEvent,
  type ClaudeRoundEvent,
  type RuntimeError,
  type Usage,
} from "../../contracts/index.js";
import { zero, tokenKeys, add, error, failure, contentOf } from "./helpers.js";
import { type Round, type Session } from "./types.js";
import type { RuntimeContext } from "./types.js";

/** Round endings, failures and session disposal. */
export function roundsFunctions(
  ctx: RuntimeContext,
): Pick<RuntimeContext, "finish" | "track" | "dispose" | "abort" | "reject"> {
  const finish = (
    session: Session,
    round: Round,
    reason: Extract<ClaudeRoundEvent, { type: "round_end" }>["reason"],
    runtimeError?: RuntimeError,
    terminal?: Extract<ClaudeDriverEvent, { type: "turn_end" }>,
  ): void => {
    const { policyState } = ctx;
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

  const track = (session: Session, operation: Promise<void>): void => {
    const { finish, dispose } = ctx;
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
    const { decisions, nativeResults, releasedNative, finish } = ctx;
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
    const { finish, track, dispose } = ctx;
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
    const { track, dispose, abort } = ctx;
    if (session.active && !session.active.done)
      abort(session, session.active, cause);
    else {
      session.failure = cause;
      track(session, session.driver.interrupt(cause.message));
      void dispose(session).catch(() => {});
    }
  };
  return { finish, track, dispose, abort, reject };
}
