import { describe, expect, it } from "vitest";
import type { Context, Model, Tool } from "@oh-my-pi/pi-ai";
import { toRequest } from "../../../src/adapters/omp/request.js";
import { readRuntimeConfiguration } from "../../../entrypoints/config.js";

const model = { id: "claude-haiku-4-5", reasoning: false } as Model;
const session = { sessionId: "host", branchId: "root", historyRevision: "0" };
const tool = (name: string) =>
  ({
    name,
    description: name,
    parameters: { type: "object" },
  }) as unknown as Tool;
const context: Context = {
  systemPrompt: ["one"],
  messages: [{ role: "user", content: "hello", timestamp: 0 }],
  tools: [tool("read"), tool("claude_bash"), tool("claude_read")],
};

describe("OMP rounds with projected native calls", () => {
  it("keeps projected tools away from Claude and enables only natives whose OMP tool is active", () => {
    const base = readRuntimeConfiguration({
      PI_CLAUDE_INTERNAL_TOOLS: '["Bash","Read","Edit"]',
    });
    const request = toRequest(
      model,
      context,
      {},
      { ...base, settings: { ...base.settings, nativeToolCalls: "host" } },
      session,
      "/project",
    );
    expect(request.tools.map((t) => t.name)).toEqual(["read"]);
    expect(request.settings.claudeTools).toEqual(["Bash", "Read"]);
  });

  it("changes nothing without projection", () => {
    const base = readRuntimeConfiguration({
      PI_CLAUDE_INTERNAL_TOOLS: '["Bash","Read","Edit"]',
    });
    const request = toRequest(model, context, {}, base, session, "/project");
    expect(request.tools.map((t) => t.name)).toEqual([
      "read",
      "claude_bash",
      "claude_read",
    ]);
    expect(request.settings.claudeTools).toEqual(["Bash", "Read", "Edit"]);
  });
});
