import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ClaudeDriverSession,
  DriverSessionRequest,
  RuntimeSettings,
} from "../../../src/contracts/index.js";
import { createCliDriver } from "../../../src/drivers/cli/index.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function launchArgs(
  settings: Partial<RuntimeSettings>,
): Promise<string[]> {
  const directory = await mkdtemp(join(tmpdir(), "pcc-tool-mode-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const receipt = join(directory, "receipt.json");
  const request: DriverSessionRequest = {
    identity: {
      sessionId: "host-mode",
      branchId: "main",
      historyRevision: "1",
      driver: "cli",
      cwd: process.cwd(),
      configurationDigest: "mode",
      history: { messages: [], messageDigests: [], digest: "empty" },
    },
    resume: { mode: "fresh", restoration: "none", reason: "offline test" },
    model: "offline-model",
    systemPrompt: "Offline system",
    tools: [],
    settings: {
      toolResultTimeoutMs: 1000,
      claudeTools: ["Read"],
      userMcpServers: [],
      ...settings,
    },
    auth: { mode: "claude-login" },
  };
  const session: ClaudeDriverSession = await createCliDriver({
    executable: fileURLToPath(new URL("./offline-claude.mjs", import.meta.url)),
    environment: {
      ANTHROPIC_API_KEY: undefined,
      ANTHROPIC_AUTH_TOKEN: undefined,
      ANTHROPIC_BASE_URL: undefined,
      CLAUDE_CODE_OAUTH_TOKEN: undefined,
      CLAUDE_CODE_USE_BEDROCK: undefined,
      CLAUDE_CODE_USE_VERTEX: undefined,
      PCC_RECEIPT: receipt,
    },
    shutdownTimeoutMs: 60,
    normalizerFactory: () => ({ normalize: () => [] }),
  }).openSession(request);
  cleanup.push(() => session.close());
  return vi.waitFor(
    async () =>
      (JSON.parse(await readFile(receipt, "utf8")) as { args: string[] }).args,
  );
}

describe("CLI read-only turns", () => {
  it("starts Claude Code in plan permission mode for a read-only turn", async () => {
    const args = await launchArgs({ toolMode: "read-only" });
    expect(args.slice(args.indexOf("--permission-mode"))).toEqual(
      expect.arrayContaining(["--permission-mode", "plan"]),
    );
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("plan");
  });

  it("passes no permission mode otherwise, as before", async () => {
    expect(await launchArgs({})).not.toContain("--permission-mode");
    expect(await launchArgs({ toolMode: "full" })).not.toContain(
      "--permission-mode",
    );
  });
});
