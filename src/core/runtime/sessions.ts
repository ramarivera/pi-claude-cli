import {
  resolveResumePlan,
  type DriverSessionRequest,
  type HostRoundRequest,
  type HostToolCall,
  type HostToolResult,
  type SessionIdentity,
  type TranscriptMessage,
} from "../../contracts/index.js";
import { gateSettings } from "../native-tool-policy.js";
import { effectiveSettings } from "../tool-mode.js";
import {
  digest,
  identity,
  messageDigest,
  precedingHistory,
} from "../history.js";
import { zero, error, failure, reconcile } from "./helpers.js";
import { type Session } from "./types.js";
import type { RuntimeContext } from "./types.js";

/** Opening, reusing and pumping driver sessions. */
export function sessionsFunctions(
  ctx: RuntimeContext,
): Pick<RuntimeContext, "pump" | "open" | "acquireSession" | "acquire"> {
  const pump = async (session: Session): Promise<void> => {
    const { finish, dispose, handle } = ctx;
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
    const { options, sessions, pump } = ctx;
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
    const { options, sessions, opening, invalidated, dispose, reject, open } =
      ctx;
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
    const { acquiring, acquireSession } = ctx;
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
  return { pump, open, acquireSession, acquire };
}
