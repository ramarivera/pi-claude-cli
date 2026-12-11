import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { ClaudeRuntime } from "../../../src/contracts/index.js";
import { registerNativeTools } from "../../../src/adapters/omp/native-tools.js";

describe("OMP tools for Claude's own tools", () => {
  it("registers one OMP tool per enabled native tool with its approval tier", async () => {
    const tools: {
      name: string;
      approval: string;
      loadMode: string;
      execute: (
        id: string,
        params: unknown,
        signal?: AbortSignal,
      ) => Promise<unknown>;
    }[] = [];
    const api = {
      registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
    } as unknown as ExtensionAPI;
    const releaseNativeToolCall = vi.fn(async (id: string) => ({
      toolCallId: id,
      toolName: "claude_bash",
      content: [
        { type: "text" as const, text: "hi" },
        { type: "resource_link" as const, uri: "file:///x", name: "x" },
      ],
      isError: false,
    }));
    const runtime = { releaseNativeToolCall } as unknown as ClaudeRuntime;
    registerNativeTools(api, ["Bash", "Read", "Edit"], async () => runtime);
    expect(
      tools.map(({ name, approval, loadMode }) => ({
        name,
        approval,
        loadMode,
      })),
    ).toEqual([
      { name: "claude_bash", approval: "exec", loadMode: "essential" },
      { name: "claude_read", approval: "read", loadMode: "essential" },
      { name: "claude_edit", approval: "write", loadMode: "essential" },
    ]);
    const signal = new AbortController().signal;
    expect(
      await tools[0]!.execute("toolu_1", { command: "x" }, signal),
    ).toEqual({
      content: [{ type: "text", text: "hi" }],
      isError: false,
    });
    expect(releaseNativeToolCall).toHaveBeenCalledWith("toolu_1", signal);
  });
});
