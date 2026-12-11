import {
  type ClaudeDriverEvent,
  type ContentDelta,
  type HostToolCall,
} from "../../contracts/index.js";
import { projectedNativeName } from "../../drivers/native-tool-calls.js";
import { digest } from "../history.js";
import { error, copy } from "./helpers.js";
import {
  type Message,
  type CompletedProposal,
  type Round,
  type Session,
} from "./types.js";
import type { RuntimeContext } from "./types.js";

/** Host tool proposals, content deltas and event tracing. */
export function proposalsFunctions(
  ctx: RuntimeContext,
): Pick<RuntimeContext, "propose" | "delta" | "traced"> {
  const propose = (
    session: Session,
    round: Round,
    call: HostToolCall,
    dispatchReady = false,
  ): boolean => {
    const { policyState, abort, reject } = ctx;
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
    const { abort } = ctx;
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
  return { propose, delta, traced };
}
