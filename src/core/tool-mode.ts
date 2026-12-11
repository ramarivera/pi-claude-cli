import type { RuntimeSettings } from "../contracts/index.js";

/** Claude Code's own tools that only read the workspace. */
export const READ_ONLY_CLAUDE_TOOLS: readonly string[] = [
  "Read",
  "Glob",
  "Grep",
];

/**
 * The settings a session really runs with. A read-only turn keeps only the
 * enabled read-only native tools and no user MCP servers (their tools could
 * write), so Claude can't edit files, run commands or start background work.
 * Host tools are unaffected: the host runs those itself.
 */
export function effectiveSettings(settings: RuntimeSettings): RuntimeSettings {
  if (settings.toolMode !== "read-only") return settings;
  return {
    ...settings,
    claudeTools: settings.claudeTools.filter((tool) =>
      READ_ONLY_CLAUDE_TOOLS.includes(tool),
    ),
    userMcpServers: [],
  };
}
