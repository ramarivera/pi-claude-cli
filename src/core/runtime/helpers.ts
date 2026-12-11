/** Pure helpers for rounds, usage and history reconciliation. */
import {
  type AssistantContent,
  type HostRoundRequest,
  type HostToolCall,
  type InteractionRequest,
  type InteractionResponse,
  type RuntimeError,
  type TranscriptMessage,
  type Usage,
} from "../../contracts/index.js";
import { effectiveSettings } from "../tool-mode.js";
import { digest, messageDigest } from "../history.js";
import { type Message, type Round } from "./types.js";

export const zero = (): Usage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});
export const tokenKeys = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
] as const;
export function add(a: Usage, b: Usage): Usage {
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
export function error(
  code: RuntimeError["code"],
  message: string,
): RuntimeError {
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
export function failure(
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
export function copy(content: AssistantContent): AssistantContent {
  return content.type === "tool_call"
    ? { ...content, arguments: structuredClone(content.arguments) }
    : { ...content };
}
export function contentOf(round: Round): AssistantContent[] {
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
export function untilStopped<T>(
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
export function message(round: Round, id: string): Message {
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
export function permission(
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
export function reconcile(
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
export function acknowledgesMessage(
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
