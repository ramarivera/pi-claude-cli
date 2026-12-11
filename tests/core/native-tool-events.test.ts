import { describe, expect, it } from "vitest";
import { createClaudeEventNormalizer } from "../../src/core/index.js";

const normalizer = () =>
  createClaudeEventNormalizer({
    tools: [
      {
        name: "read",
        description: "host read",
        owner: "host",
        inputSchema: {},
      },
    ],
    hostMcpServerName: "host",
    requestedModel: "model",
  });

const assistant = (content: unknown[], parent: string | null = null) => ({
  type: "assistant",
  session_id: "s",
  parent_tool_use_id: parent,
  uuid: `snap-${JSON.stringify(content).length}-${parent}`,
  message: { id: "m1", model: "model", content, stop_reason: "tool_use" },
});
const user = (content: unknown[]) => ({
  type: "user",
  session_id: "s",
  parent_tool_use_id: null,
  message: { role: "user", content },
});
const native = (events: readonly { type: string }[]) =>
  events.filter(
    (event) =>
      event.type === "native_tool_use" || event.type === "native_tool_result",
  );

describe("native tool call events", () => {
  it("reports each of Claude's own calls once, with its full input, but not host calls", () => {
    const n = normalizer();
    const frame = assistant([
      {
        type: "tool_use",
        id: "t1",
        name: "Bash",
        input: { command: "ls -la" },
      },
      {
        type: "tool_use",
        id: "h1",
        name: "mcp__host__read",
        input: { path: "a" },
      },
    ]);
    expect(native(n.normalize(frame))).toEqual([
      {
        type: "native_tool_use",
        call: {
          type: "tool_call",
          id: "t1",
          name: "Bash",
          arguments: { command: "ls -la" },
        },
        owner: "claude",
        attribution: {
          claudeSessionId: "s",
          parentToolUseId: null,
          messageId: "m1",
          toolUseId: "t1",
        },
      },
    ]);
    expect(native(n.normalize({ ...frame, uuid: "again" }))).toEqual([]);
  });

  it("doesn't report a call from the partial stream start, whose input is still empty", () => {
    const n = normalizer();
    n.normalize({
      type: "stream_event",
      session_id: "s",
      parent_tool_use_id: null,
      event: { type: "message_start", message: { id: "m1", model: "model" } },
    });
    const events = n.normalize({
      type: "stream_event",
      session_id: "s",
      parent_tool_use_id: null,
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "t1", name: "Bash", input: {} },
      },
    });
    expect(native(events)).toEqual([]);
  });

  it("reports Claude's own result for a reported call, text and images, once", () => {
    const n = normalizer();
    n.normalize(
      assistant([
        { type: "tool_use", id: "t1", name: "Read", input: { file_path: "x" } },
      ]),
    );
    const result = user([
      {
        type: "tool_result",
        tool_use_id: "t1",
        content: [
          { type: "text", text: "line 1" },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "AAAA" },
          },
        ],
      },
      { type: "tool_result", tool_use_id: "unknown", content: "not ours" },
    ]);
    expect(native(n.normalize(result))).toEqual([
      {
        type: "native_tool_result",
        toolUseId: "t1",
        content: [
          { type: "text", text: "line 1" },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
        isError: false,
        attribution: {
          claudeSessionId: "s",
          parentToolUseId: null,
          toolUseId: "t1",
        },
      },
    ]);
    expect(native(n.normalize(result))).toEqual([]);
  });

  it("marks failed results and string results", () => {
    const n = normalizer();
    n.normalize(
      assistant([
        {
          type: "tool_use",
          id: "t2",
          name: "Bash",
          input: { command: "false" },
        },
      ]),
    );
    expect(
      native(
        n.normalize(
          user([
            {
              type: "tool_result",
              tool_use_id: "t2",
              content: "exit 1",
              is_error: true,
            },
          ]),
        ),
      ),
    ).toMatchObject([
      {
        type: "native_tool_result",
        toolUseId: "t2",
        content: [{ type: "text", text: "exit 1" }],
        isError: true,
      },
    ]);
  });

  it("labels a subagent's calls", () => {
    const n = normalizer();
    expect(
      native(
        n.normalize(
          assistant(
            [
              {
                type: "tool_use",
                id: "s1",
                name: "Grep",
                input: { pattern: "x" },
              },
            ],
            "parent",
          ),
        ),
      ),
    ).toMatchObject([{ type: "native_tool_use", owner: "subagent" }]);
  });
});

describe("host MCP namespace", () => {
  it("never reports mcp__host__ names as native, even inactive or from a subagent", () => {
    const n = createClaudeEventNormalizer({
      tools: [],
      hostMcpServerName: "host",
      requestedModel: "model",
    });
    for (const parent of [null, "parent"])
      expect(
        n
          .normalize({
            type: "assistant",
            session_id: "s",
            parent_tool_use_id: parent,
            uuid: `snap-${parent}`,
            message: {
              id: `m-${parent}`,
              model: "model",
              content: [
                {
                  type: "tool_use",
                  id: `h-${parent}`,
                  name: "mcp__host__inactive",
                  input: {},
                },
              ],
              stop_reason: "tool_use",
            },
          })
          .filter((event) => event.type === "native_tool_use"),
      ).toEqual([]);
  });
});
