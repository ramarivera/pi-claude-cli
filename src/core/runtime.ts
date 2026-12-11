import {
  type ClaudeRoundEvent,
  type ClaudeRuntime,
  type ClaudeRuntimeOptions,
  type HistoryInvalidationReason,
  type HostSessionIdentity,
  type HostToolResult,
} from "../contracts/index.js";
import { Channel } from "./channel.js";
import { NativeToolDecisions } from "./native-tool-policy.js";
import { NativeResultWaiters } from "../drivers/native-tool-calls.js";
import { currentPrompt, currentPromptMessages, digest } from "./history.js";
import { zero, error, failure } from "./runtime/helpers.js";
import {
  type Round,
  type Session,
  type RuntimeContext,
  type RoundPolicyState,
} from "./runtime/types.js";
import { roundsFunctions } from "./runtime/rounds.js";
import { nativePolicyFunctions } from "./runtime/native-policy.js";
import { steeringFunctions } from "./runtime/steering.js";
import { proposalsFunctions } from "./runtime/proposals.js";
import { eventsFunctions } from "./runtime/events.js";
import { sessionsFunctions } from "./runtime/sessions.js";

/** Native projection entries a runtime holds, for leak checks. */
const nativeBookkeeping = new WeakMap<ClaudeRuntime, () => number>();
export function nativeBookkeepingSize(runtime: ClaudeRuntime): number {
  return nativeBookkeeping.get(runtime)?.() ?? 0;
}

/** How long a host's early release waits for Claude's hook to park. */
const NATIVE_PARK_GRACE_MS = 2000;

/** The selected driver is the only transport; no cross-driver retry or global state. */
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
  const policyState = new WeakMap<Round, RoundPolicyState>();

  // Every slot is filled below before any of these functions can run.
  const ctx = {
    options,
    sessions,
    opening,
    acquiring,
    invalidated,
    decisions,
    nativeResults,
    releasedNative,
    policyState,
  } as RuntimeContext;
  Object.assign(
    ctx,
    roundsFunctions(ctx),
    nativePolicyFunctions(ctx),
    steeringFunctions(ctx),
    proposalsFunctions(ctx),
    eventsFunctions(ctx),
    sessionsFunctions(ctx),
  );
  const { finish, dispose, abort, startSteering, handle, acquire } = ctx;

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
