import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedAnthropicRequest {
  method: string;
  path: string;
  apiKey: string | undefined;
  body: Record<string, unknown>;
}

export interface FakeAnthropicServer {
  readonly url: string;
  readonly requests: RecordedAnthropicRequest[];
  abortedStreams: number;
  close(): Promise<void>;
}

interface ContentBlock {
  type?: string;
  text?: string;
  tool_use_id?: string;
  content?: unknown;
}

interface WireMessage {
  role?: string;
  content?: string | ContentBlock[];
}

function readJsonBody(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("error", reject);
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
  });
}

function extractToolResult(
  messages: readonly WireMessage[],
  toolUseId: string,
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const content = messages[index]?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type !== "tool_result" || block.tool_use_id !== toolUseId)
        continue;
      if (typeof block.content === "string") return block.content.trim();
      if (Array.isArray(block.content)) {
        return (block.content as ContentBlock[])
          .filter(
            (item) =>
              item?.type === "text" &&
              typeof item.text === "string" &&
              !item.text.trimStart().startsWith("<system-reminder>"),
          )
          .map((item) => item.text!)
          .join("")
          .trim();
      }
      return JSON.stringify(block.content ?? "");
    }
  }
  return undefined;
}

function latestUserText(messages: readonly WireMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    if (typeof message.content === "string") return message.content;
    if (Array.isArray(message.content)) {
      const texts = message.content
        .filter(
          (block) => block?.type === "text" && typeof block.text === "string",
        )
        .map((block) => block.text!);
      if (texts.length > 0) return texts.join("\n");
    }
  }
  return "";
}

function writeSse(
  response: ServerResponse,
  event: string,
  data: Record<string, unknown>,
): void {
  response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function startSse(response: ServerResponse): void {
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  response.flushHeaders();
}

export async function startFakeAnthropicServer(): Promise<FakeAnthropicServer> {
  const requests: RecordedAnthropicRequest[] = [];
  const openResponses = new Set<ServerResponse>();
  let sequence = 0;

  const state: FakeAnthropicServer = {
    url: "",
    requests,
    abortedStreams: 0,
    close: async () => {},
  };

  const server: Server = createServer(async (request, response) => {
    const path = (request.url ?? "/").split("?")[0] ?? "/";
    let body: Record<string, unknown> = {};
    try {
      body = await readJsonBody(request);
    } catch {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Invalid JSON" } }));
      return;
    }

    if (request.method === "POST" && path === "/v1/messages/count_tokens") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ input_tokens: 12 }));
      return;
    }

    if (request.method !== "POST" || path !== "/v1/messages") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({}));
      return;
    }

    const apiKeyHeader = request.headers["x-api-key"];
    requests.push({
      method: request.method,
      path,
      apiKey: typeof apiKeyHeader === "string" ? apiKeyHeader : undefined,
      body,
    });

    const model =
      typeof body.model === "string" ? body.model : "claude-sonnet-4-6";
    const messages = Array.isArray(body.messages)
      ? (body.messages as WireMessage[])
      : [];
    const id = `msg_offline_${++sequence}`;

    if (body.stream !== true) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id,
          type: "message",
          role: "assistant",
          model,
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
      return;
    }

    const toolResultText = extractToolResult(messages, "toolu_offline_real_1");
    const prompt = latestUserText(messages);

    if (toolResultText !== undefined) {
      const usage = {
        input_tokens: 150,
        cache_creation_input_tokens: 40,
        cache_read_input_tokens: 60,
        cache_creation: {
          ephemeral_5m_input_tokens: 24,
          ephemeral_1h_input_tokens: 16,
        },
      };
      startSse(response);
      writeSse(response, "message_start", {
        type: "message_start",
        message: {
          id,
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { ...usage, output_tokens: 1 },
        },
      });
      writeSse(response, "content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      writeSse(response, "content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Host tool answered: " },
      });
      writeSse(response, "content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: toolResultText },
      });
      writeSse(response, "content_block_stop", {
        type: "content_block_stop",
        index: 0,
      });
      writeSse(response, "message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { ...usage, output_tokens: 19 },
      });
      writeSse(response, "message_stop", { type: "message_stop" });
      response.end();
      return;
    }

    if (prompt.includes("offline-tool-turn")) {
      const usage = {
        input_tokens: 100,
        cache_creation_input_tokens: 30,
        cache_read_input_tokens: 10,
        cache_creation: {
          ephemeral_5m_input_tokens: 20,
          ephemeral_1h_input_tokens: 10,
        },
      };
      startSse(response);
      writeSse(response, "message_start", {
        type: "message_start",
        message: {
          id,
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { ...usage, output_tokens: 1 },
        },
      });
      writeSse(response, "content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "tool_use",
          id: "toolu_offline_real_1",
          name: "mcp__host__echo",
          input: {},
        },
      });
      writeSse(response, "content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: {
          type: "input_json_delta",
          partial_json: '{"value":"ping-from-claude"}',
        },
      });
      writeSse(response, "content_block_stop", {
        type: "content_block_stop",
        index: 0,
      });
      writeSse(response, "message_delta", {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { ...usage, output_tokens: 14 },
      });
      writeSse(response, "message_stop", { type: "message_stop" });
      response.end();
      return;
    }

    if (prompt.includes("offline-abort-turn")) {
      openResponses.add(response);
      response.on("close", () => {
        if (openResponses.delete(response)) {
          state.abortedStreams++;
          if (!response.writableEnded) response.end();
        }
      });
      startSse(response);
      writeSse(response, "message_start", {
        type: "message_start",
        message: {
          id,
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 50, output_tokens: 1 },
        },
      });
      writeSse(response, "content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      writeSse(response, "content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: {
          type: "text_delta",
          text: "Streaming partial before abort...",
        },
      });
      return;
    }

    const usage = {
      input_tokens: 120,
      cache_creation_input_tokens: 45,
      cache_read_input_tokens: 30,
      cache_creation: {
        ephemeral_5m_input_tokens: 25,
        ephemeral_1h_input_tokens: 20,
      },
    };
    startSse(response);
    writeSse(response, "message_start", {
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { ...usage, output_tokens: 1 },
      },
    });
    writeSse(response, "content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    });
    writeSse(response, "content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Hello from " },
    });
    writeSse(response, "content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "offline fake Anthropic!" },
    });
    writeSse(response, "content_block_stop", {
      type: "content_block_stop",
      index: 0,
    });
    writeSse(response, "message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { ...usage, output_tokens: 17 },
    });
    writeSse(response, "message_stop", { type: "message_stop" });
    response.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  (state as { url: string }).url = `http://127.0.0.1:${address.port}`;
  state.close = async () => {
    const responses = [...openResponses];
    openResponses.clear();
    for (const response of responses) {
      response.destroy();
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return state;
}
