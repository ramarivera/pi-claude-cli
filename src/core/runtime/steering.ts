import { type HostToolCall } from "../../contracts/index.js";
import { randomUUID } from "node:crypto";
import { error, failure, copy, untilStopped } from "./helpers.js";
import { type Round, type QueuedSteering, type Session } from "./types.js";
import type { RuntimeContext } from "./types.js";

/** Parked host calls and queued steering. */
export function steeringFunctions(
  ctx: RuntimeContext,
): Pick<
  RuntimeContext,
  "park" | "maybeParked" | "splitSteering" | "startSteering"
> {
  const park = (session: Session, call: HostToolCall): void => {
    const { reject } = ctx;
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
    const { policyState, finish } = ctx;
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
    const { finish } = ctx;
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
    const { options, finish, reject, splitSteering } = ctx;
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
        | import("../../contracts/index.js").ActiveSteeringClaim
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
  return { park, maybeParked, splitSteering, startSteering };
}
