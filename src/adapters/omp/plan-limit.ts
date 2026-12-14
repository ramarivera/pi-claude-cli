import { randomUUID } from "node:crypto";
import type {
  ClaudeEventNormalizerFactory,
  HostRoundRequest,
  RuntimeError,
  UnsequencedClaudeDriverEvent as Event,
} from "../../contracts/index.js";
import { createClaudeEventNormalizer } from "../../core/normalizer.js";

export interface PlanLimit {
  kind: "plan_limit";
  /** Unix seconds, only when supplied by this rejection. */
  resetsAt?: number;
}

type Frame = Record<string, unknown>;
type Failure = Extract<Event, { type: "session_error" }>;
const windows = new Set([
  "five_hour",
  "seven_day",
  "seven_day_opus",
  "seven_day_sonnet",
]);
// Secondary overage policy can accompany a plan rejection. Never accept
// credit exhaustion, spend caps, paused organizations or unknown reasons.
const disabledOverage = new Set([
  "overage_not_provisioned",
  "org_level_disabled",
  "seat_tier_level_disabled",
  "member_level_disabled",
  "org_service_level_disabled",
  "no_limits_configured",
]);
const fields = new Set([
  "overageStatus",
  "overageDisabledReason",
  "overageResetsAt",
  "status",
  "rateLimitType",
  "resetsAt",
  "isUsingOverage",
  "overageInUse",
  "utilization",
]);

function record(value: unknown): value is Frame {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Claude Code 2.1.332 also emits usage_limit_reached for spend caps.
// These wrapper fields aren't declared by the SDK. Fail closed on new shapes.
function rejection(frame: Frame): PlanLimit | undefined {
  const params = frame.api_error_params;
  if (
    frame.error !== "rate_limit" ||
    frame.api_error !== "usage_limit_reached" ||
    frame.parent_tool_use_id !== null ||
    frame.is_api_error_message !== true ||
    !record(frame.message) ||
    !Array.isArray(frame.message.content) ||
    frame.message.content.length !== 1 ||
    !record(frame.message.content[0]) ||
    frame.message.content[0].type !== "text" ||
    frame.message.role !== "assistant" ||
    !record(params) ||
    Object.keys(params).length !== 1
  )
    return;
  const info = params.rate_limit_info;
  if (
    !record(info) ||
    info.status !== "rejected" ||
    typeof info.rateLimitType !== "string" ||
    !windows.has(info.rateLimitType) ||
    info.isUsingOverage !== false ||
    (info.overageInUse !== undefined && info.overageInUse !== false) ||
    (info.overageDisabledReason !== undefined &&
      (typeof info.overageDisabledReason !== "string" ||
        !disabledOverage.has(info.overageDisabledReason))) ||
    (info.overageStatus !== undefined &&
      info.overageStatus !== "rejected" &&
      info.overageStatus !== "allowed_warning" &&
      info.overageStatus !== "allowed") ||
    (info.overageResetsAt !== undefined &&
      !Number.isSafeInteger(info.overageResetsAt)) ||
    Object.keys(info).some((key) => !fields.has(key))
  )
    return;
  const reset = info.resetsAt;
  return {
    kind: "plan_limit",
    ...(typeof reset === "number" &&
    Number.isSafeInteger(reset) &&
    reset >= 0 &&
    reset <= 8_640_000_000_000
      ? { resetsAt: reset }
      : {}),
  };
}

function liveMain(frame: Frame): boolean {
  return (
    !frame.historical &&
    frame.parent_tool_use_id == null &&
    frame.agent_id === undefined &&
    frame.task_id === undefined &&
    frame.subagent_type === undefined &&
    frame.resume_reason === undefined &&
    frame.local_command === undefined &&
    !frame.isReplay &&
    !frame.is_replay &&
    !frame.is_virtual &&
    !frame.aborted &&
    frame.supersedes === undefined &&
    !frame.resumed_from_incomplete_thinking
  );
}

function singleton(ids: unknown, uuid: string): boolean {
  return Array.isArray(ids) && ids.length === 1 && ids[0] === uuid;
}

function matches(frame: Frame, session: string, uuid: string): boolean {
  return (
    liveMain(frame) &&
    frame.session_id === session &&
    frame.user_message_uuid === uuid &&
    singleton(frame.user_message_uuids, uuid) &&
    frame.api_error_code === undefined &&
    (frame.api_error_type === undefined ||
      frame.api_error_type === "rate_limit_error") &&
    (frame.api_error_status == null || frame.api_error_status === 429)
  );
}

// Init and requesting may echo just the consumed list. Benign diagnostics
// never supply proof, and a conflicting echo makes the turn ineligible.
function diagnostic(
  frame: Frame,
  session: string,
  uuid: string,
  pending: boolean,
): boolean {
  if (
    frame.session_id !== session ||
    !liveMain(frame) ||
    frame.user_message_uuid !== undefined ||
    (frame.user_message_uuids !== undefined &&
      !singleton(frame.user_message_uuids, uuid))
  )
    return false;
  switch (frame.type) {
    case "rate_limit_event":
      return true;
    case "stream_event":
      return record(frame.event) && frame.event.type === "ping";
    case "system":
      return (
        frame.subtype === "status" ||
        (!pending && frame.subtype === "init") ||
        (typeof frame.subtype === "string" && frame.subtype.startsWith("hook_"))
      );
    default:
      return false;
  }
}

// Same-session activity may precede the refusal. It never replaces either
// echo. Only accept tool results for a call observed on this prompt.
function progress(
  frame: Frame,
  session: string,
  uuid: string,
  tools: Set<string>,
) {
  if (
    !liveMain(frame) ||
    frame.session_id !== session ||
    (frame.user_message_uuid !== undefined &&
      frame.user_message_uuid !== uuid) ||
    (frame.user_message_uuids !== undefined &&
      !singleton(frame.user_message_uuids, uuid)) ||
    frame.error !== undefined ||
    frame.api_error !== undefined ||
    frame.is_api_error_message
  )
    return false;
  if (frame.type === "stream_event")
    return (
      record(frame.event) &&
      typeof frame.event.type === "string" &&
      [
        "message_start",
        "content_block_start",
        "content_block_delta",
        "content_block_stop",
        "message_delta",
        "message_stop",
      ].includes(frame.event.type)
    );
  const msg = frame.message;
  if (!record(msg) || !Array.isArray(msg.content) || !msg.content.length)
    return false;
  if (
    frame.type === "assistant" &&
    msg.role === "assistant" &&
    msg.stop_reason === "tool_use"
  ) {
    const previous = tools.size;
    for (const block of msg.content) {
      if (
        record(block) &&
        block.type === "tool_use" &&
        typeof block.id === "string" &&
        block.id
      )
        tools.add(block.id);
    }
    return tools.size > previous;
  }
  return (
    frame.type === "user" &&
    msg.role === "user" &&
    msg.content.every(
      (block) =>
        record(block) &&
        block.type === "tool_result" &&
        typeof block.tool_use_id === "string" &&
        tools.delete(block.tool_use_id),
    )
  );
}

// The producer uses the success variant even for API failures. Budget and
// turn limits use separate variants and cannot confirm the assistant.
function failedResult(
  payload: Frame,
  terminal: Event | undefined,
): terminal is Extract<Event, { type: "turn_end" }> {
  return (
    payload.type === "result" &&
    payload.subtype === "success" &&
    payload.is_error === true &&
    payload.terminal_reason === "api_error" &&
    payload.api_error === "usage_limit_reached" &&
    payload.api_error_params === undefined &&
    payload.errors === undefined &&
    payload.deferred_tool_use === undefined &&
    (payload.queued_turn_count === undefined ||
      payload.queued_turn_count === 0) &&
    terminal?.type === "turn_end" &&
    terminal.status === "error" &&
    terminal.isError
  );
}

// Private fields keep the proof out of serialized driver observations. The
// runtime passes the very same error to the round terminal.
class VerifiedRejection implements RuntimeError {
  readonly code = "runtime";
  readonly subtype = "rate_limit";
  readonly message: string;
  readonly #session: string;
  readonly #round: string;
  readonly #limit: PlanLimit;
  constructor(
    message: string,
    session: string,
    round: string,
    limit: PlanLimit,
  ) {
    this.message = message;
    this.#session = session;
    this.#round = round;
    this.#limit = limit;
  }
  forReply(request: HostRoundRequest, session?: string) {
    if (
      request.auth.mode === "claude-login" &&
      request.input.kind === "prompt" &&
      !request.input.messages &&
      !request.signal?.aborted &&
      request.roundId === this.#round &&
      session === this.#session
    )
      return this.#limit;
  }
}

export function verifiedPlanLimit(
  error: RuntimeError | undefined,
  request: HostRoundRequest,
  session?: string,
) {
  return error instanceof VerifiedRejection
    ? error.forReply(request, session)
    : undefined;
}

// One instance per native session. No ambient session events or host turn
// pointers participate in binding a reply to the UUID actually written.
export const createOmpEventNormalizer: ClaudeEventNormalizerFactory = (
  options,
) => {
  const base = createClaudeEventNormalizer(options);
  // Once initialization conflicts, a later frame cannot repair the session.
  let session: string | undefined | null;
  let issued:
    | { uuid: string; round: string; emit: (event: Event) => void }
    | undefined;
  let pending:
    | {
        failure: Failure;
        limit: PlanLimit;
      }
    | undefined;
  const tools = new Set<string>();
  function clear() {
    tools.clear();
    issued = undefined;
    pending = undefined;
  }
  function flushPrompt() {
    const held = pending,
      current = issued;
    clear();
    if (held) current?.emit(held.failure);
  }
  return {
    flushPrompt,
    issuePrompt(prompt, emit) {
      flushPrompt();
      if (prompt.steering) return;
      const uuid = randomUUID();
      if (!prompt.replay) issued = { uuid, round: prompt.turnId, emit };
      return uuid;
    },
    cancelPrompt: clear,
    normalize(payload) {
      const events = base.normalize(payload);
      if (!record(payload)) {
        clear();
        return events;
      }
      if (payload.type === "system" && payload.subtype === "init") {
        const init = events[0];
        if (
          events.length === 1 &&
          init?.type === "initialized" &&
          (session === undefined || session === init.claudeSessionId) &&
          (init.authSource === "none" || init.authSource === "oauth") &&
          liveMain(payload) &&
          init.claudeSessionId.trim() === init.claudeSessionId
        )
          session = init.claudeSessionId;
        else session = null;
      }
      if (!issued) return events;
      if (session && diagnostic(payload, session, issued.uuid, !!pending))
        return events;
      const current = issued;
      if (pending) {
        const { failure, limit } = pending;
        clear();
        if (
          session &&
          matches(payload, session, current.uuid) &&
          failedResult(payload, events[0])
        ) {
          return [
            {
              ...events[0],
              error: new VerifiedRejection(
                failure.error.message,
                session,
                current.round,
                limit,
              ),
            },
          ];
        }
        return [failure, ...events];
      }
      if (session && progress(payload, session, current.uuid, tools))
        return events;
      if (
        payload.type === "assistant" &&
        session &&
        matches(payload, session, current.uuid)
      ) {
        const limit = rejection(payload);
        const failure = events.find((event) => event.type === "session_error");
        if (
          limit &&
          failure?.error.subtype === "rate_limit" &&
          events.some((event) => event.type === "assistant_snapshot")
        ) {
          // The transport and host watchdog own the deadline. EOF flushes
          // the unclassified failure. A terminal keeps its usage and cost.
          pending = { failure, limit };
          return events.filter((event) => event !== failure);
        }
      }
      clear();
      return events;
    },
  };
};
