import { NativeToolDecisions } from "../native-tool-policy.js";
import { type Round, type Session } from "./types.js";
import type { RuntimeContext } from "./types.js";

/** Host policy decisions on projected native calls. */
export function nativePolicyFunctions(
  ctx: RuntimeContext,
): Pick<
  RuntimeContext,
  | "policyFor"
  | "dropProjected"
  | "settlePolicy"
  | "nativeCallsOn"
  | "decisionsFor"
> {
  const policyFor = (round: Round) => {
    const { policyState } = ctx;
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
    const { nativeResults, releasedNative, policyFor, maybeParked } = ctx;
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
    const { policyFor, maybeParked } = ctx;
    const round = session.active;
    if (!round) return;
    policyFor(round).awaiting.delete(id);
    maybeParked(session, round);
  };
  const nativeCallsOn = (session: Session) =>
    session.request.settings.nativeToolCalls === "host";
  const decisionsFor = (session: Session): NativeToolDecisions => {
    const { options, decisions, track, dropProjected, settlePolicy } = ctx;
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
  return {
    policyFor,
    dropProjected,
    settlePolicy,
    nativeCallsOn,
    decisionsFor,
  };
}
