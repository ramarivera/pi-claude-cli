/** Claude Code payload parsing: plain values, redaction, usage and attribution. */
import type {
  AssistantContent,
  EventAttribution,
  JsonObject,
  JsonValue,
  ToolResultContent,
  Usage,
  UnsequencedClaudeDriverEvent as Event,
} from "../../contracts/index.js";

export type RecordValue = Record<string, unknown>;
export interface BlockState {
  content?: AssistantContent;
  ended: boolean;
  snapshotSeen: boolean;
}
export interface MessageState {
  id: string;
  model?: string;
  blocks: Map<number, BlockState>;
  ended: boolean;
  usage?: Usage;
  stopReason?: string;
}

export function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;
}
export function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
export function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}
export function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}
export function redact(text: string): string {
  return text
    .replace(/\b(?:sk-ant-|sk-)[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, "$1 [redacted]")
    .replace(
      /((?:api[_-]?key|token|password|secret|authorization)\s*[=:]\s*)[^\s,;]+/gi,
      "$1[redacted]",
    )
    .slice(0, 512);
}
export function diagnostic(
  value: unknown,
  depth = 0,
  budget = { left: 4096 },
): JsonValue {
  if (budget.left <= 0 || depth > 4) return "[bounded]";
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const text = redact(value).slice(0, budget.left);
    budget.left -= text.length;
    return text;
  }
  if (Array.isArray(value))
    return value
      .slice(0, 32)
      .map((item) => diagnostic(item, depth + 1, budget));
  const object = record(value);
  if (!object) return null;
  const result: JsonObject = {};
  for (const [key, item] of Object.entries(object).slice(0, 32)) {
    budget.left -= key.length;
    if (budget.left <= 0) break;
    result[key.slice(0, 80)] =
      /key|token|secret|password|authorization|cookie|env|headers/i.test(key)
        ? "[redacted]"
        : diagnostic(item, depth + 1, budget);
  }
  return result;
}
export function json(value: unknown, depth = 0): JsonValue | undefined {
  if (depth > 64) return undefined;
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  if (typeof value === "number")
    return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    const items = value.map((item) => json(item, depth + 1));
    return items.some((item) => item === undefined)
      ? undefined
      : (items as JsonValue[]);
  }
  const object = record(value);
  if (!object) return undefined;
  const result: JsonObject = {};
  for (const [key, item] of Object.entries(object)) {
    const parsed = json(item, depth + 1);
    if (parsed === undefined) return undefined;
    result[key] = parsed;
  }
  return result;
}
export function jsonObject(value: unknown): JsonObject | undefined {
  const parsed = record(value) ? json(value) : undefined;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed
    : undefined;
}
export function usage(
  value: unknown,
  envelope?: RecordValue,
  prior?: Usage,
): Usage | undefined {
  const data = record(value);
  if (!data && !envelope?.modelUsage && envelope?.total_cost_usd === undefined)
    return prior;
  const cacheCreation = record(data?.cache_creation);
  const ephemeral5m =
    cacheCreation?.ephemeral_5m_input_tokens !== undefined
      ? number(cacheCreation.ephemeral_5m_input_tokens)
      : prior?.cacheCreationEphemeral5mInputTokens;
  const ephemeral1h =
    cacheCreation?.ephemeral_1h_input_tokens !== undefined
      ? number(cacheCreation.ephemeral_1h_input_tokens)
      : prior?.cacheCreationEphemeral1hInputTokens;
  return {
    inputTokens:
      data?.input_tokens === undefined
        ? (prior?.inputTokens ?? 0)
        : number(data.input_tokens),
    outputTokens:
      data?.output_tokens === undefined
        ? (prior?.outputTokens ?? 0)
        : number(data.output_tokens),
    cacheReadTokens:
      data?.cache_read_input_tokens === undefined
        ? (prior?.cacheReadTokens ?? 0)
        : number(data.cache_read_input_tokens),
    cacheWriteTokens:
      data?.cache_creation_input_tokens === undefined
        ? (prior?.cacheWriteTokens ?? 0)
        : number(data.cache_creation_input_tokens),
    ...(ephemeral5m !== undefined
      ? { cacheCreationEphemeral5mInputTokens: ephemeral5m }
      : {}),
    ...(ephemeral1h !== undefined
      ? { cacheCreationEphemeral1hInputTokens: ephemeral1h }
      : {}),
    ...(data?.reasoning_tokens !== undefined
      ? { reasoningTokens: number(data.reasoning_tokens) }
      : prior?.reasoningTokens !== undefined
        ? { reasoningTokens: prior.reasoningTokens }
        : {}),
    ...(envelope?.total_cost_usd !== undefined
      ? { costUsd: number(envelope.total_cost_usd) }
      : {}),
    ...(jsonObject(envelope?.modelUsage)
      ? { modelUsage: jsonObject(envelope?.modelUsage) }
      : {}),
  };
}
export function attribution(data: RecordValue): EventAttribution {
  return {
    ...(string(data.session_id)
      ? { claudeSessionId: string(data.session_id) }
      : {}),
    ...(string(data.user_message_uuid) || string(data.turn_id)
      ? { turnId: string(data.user_message_uuid) ?? string(data.turn_id) }
      : {}),
    ...(data.parent_tool_use_id === null || string(data.parent_tool_use_id)
      ? { parentToolUseId: data.parent_tool_use_id as string | null }
      : {}),
    ...(string(data.tool_use_id)
      ? { toolUseId: string(data.tool_use_id) }
      : {}),
    ...(string(data.task_id) ? { taskId: string(data.task_id) } : {}),
    ...(string(data.agent_id) ? { agentId: string(data.agent_id) } : {}),
  };
}

/** Claude's own results for native calls this normalizer reported. */
export function nativeToolResults(
  data: RecordValue,
  a: EventAttribution,
  calls: ReadonlySet<string>,
  reported: Set<string>,
): Event[] {
  const message = record(data.message);
  if (!message || !Array.isArray(message.content)) return [];
  const events: Event[] = [];
  for (const value of message.content) {
    const block = record(value);
    const id = string(block?.tool_use_id);
    if (block?.type !== "tool_result" || !id || !calls.has(id)) continue;
    if (reported.has(id)) continue;
    reported.add(id);
    const raw = block.content;
    const content: ToolResultContent[] =
      typeof raw === "string"
        ? [{ type: "text", text: raw }]
        : Array.isArray(raw)
          ? raw.flatMap((item): ToolResultContent[] => {
              const part = record(item);
              if (part?.type === "text" && typeof part.text === "string")
                return [{ type: "text", text: part.text }];
              const source = record(part?.source);
              if (
                part?.type === "image" &&
                source?.type === "base64" &&
                typeof source.data === "string" &&
                typeof source.media_type === "string"
              )
                return [
                  {
                    type: "image",
                    data: source.data,
                    mimeType: source.media_type,
                  },
                ];
              return [];
            })
          : [];
    events.push({
      type: "native_tool_result",
      toolUseId: id,
      content,
      isError: block.is_error === true,
      attribution: { ...a, toolUseId: id },
    });
  }
  return events;
}
