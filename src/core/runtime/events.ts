import {
  type ClaudeDriverEvent,
  type HostToolCall,
} from "../../contracts/index.js";
import {
  nativeToolCallName,
  projectedNativeName,
} from "../../drivers/native-tool-calls.js";
import { digest } from "../history.js";
import { error, copy, message, permission } from "./helpers.js";
import { type Session } from "./types.js";
import type { RuntimeContext } from "./types.js";

/** The per-event state machine for driver events. */
export function eventsFunctions(
  ctx: RuntimeContext,
): Pick<RuntimeContext, "handle"> {
  const handle = (
    session: Session,
    event: ClaudeDriverEvent,
    replay = false,
  ): void => {
    const {
      decisions,
      nativeResults,
      releasedNative,
      finish,
      track,
      dispose,
      abort,
      reject,
      policyFor,
      dropProjected,
      nativeCallsOn,
      decisionsFor,
      park,
      maybeParked,
      splitSteering,
      propose,
      delta,
      traced,
    } = ctx;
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
  return { handle };
}
