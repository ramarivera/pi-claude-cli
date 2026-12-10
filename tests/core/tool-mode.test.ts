import { describe, expect, it } from "vitest";
import type { RuntimeSettings } from "../../src/contracts/index.js";
import {
  effectiveSettings,
  READ_ONLY_CLAUDE_TOOLS,
} from "../../src/core/tool-mode.js";

const settings: RuntimeSettings = {
  toolResultTimeoutMs: 1000,
  claudeTools: ["Read", "Edit", "Bash", "Glob", "Write", "Grep", "Task"],
  userMcpServers: [
    {
      name: "remote",
      config: { type: "http", url: "https://example.invalid" },
    },
  ],
};

describe("read-only tool mode", () => {
  it("keeps only enabled read-only native tools and drops user MCP servers", () => {
    expect(effectiveSettings({ ...settings, toolMode: "read-only" })).toEqual({
      ...settings,
      toolMode: "read-only",
      claudeTools: ["Read", "Glob", "Grep"],
      userMcpServers: [],
    });
  });

  it("never enables a read-only tool the host didn't enable", () => {
    expect(
      effectiveSettings({
        ...settings,
        claudeTools: ["Bash", "Read"],
        toolMode: "read-only",
      }).claudeTools,
    ).toEqual(["Read"]);
  });

  it("leaves full and unset modes unchanged", () => {
    expect(effectiveSettings(settings)).toBe(settings);
    const full = { ...settings, toolMode: "full" as const };
    expect(effectiveSettings(full)).toBe(full);
  });

  it("names only tools that read", () => {
    expect(READ_ONLY_CLAUDE_TOOLS).toEqual(["Read", "Glob", "Grep"]);
  });
});
