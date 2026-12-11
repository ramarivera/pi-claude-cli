import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  claudeModels,
  listClaudeModels,
  type ListClaudeModelsOptions,
} from "../../src/drivers/models.js";
import type { ProcessSpawner } from "../../src/contracts/index.js";

/** Real transports (`claude -p` stream-json and the official Agent SDK) against a no-inference double. */
const executable = fileURLToPath(
  new URL("./offline-models.ts", import.meta.url),
);
const scratch = mkdtempSync(join(tmpdir(), "pcc-models-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let runs = 0;

type Entry = Record<string, unknown> & { event: string };
function receipt(path: string): Entry[] {
  try {
    return readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Entry);
  } catch {
    return [];
  }
}
function setup(
  driver: "cli" | "sdk",
  extra: Partial<ListClaudeModelsOptions> = {},
  fixture: Record<string, string> = {},
) {
  const path = join(scratch, `receipt-${++runs}.jsonl`);
  const options: ListClaudeModelsOptions = {
    driver,
    executable,
    auth: {
      mode: "api-key",
      apiKey: "sk-list-1",
      baseUrl: "http://127.0.0.1:9",
    },
    environment: { PCC_RECEIPT: path, ...fixture },
    ...extra,
  };
  return { options, entries: () => receipt(path) };
}
/** `claude -p` takes `--setting-sources x`; the Agent SDK passes `--setting-sources=x`. */
function settingSources(args: string[]): string | undefined {
  const index = args.indexOf("--setting-sources");
  if (index >= 0) return args[index + 1];
  return args
    .find((arg) => arg.startsWith("--setting-sources="))
    ?.slice("--setting-sources=".length);
}
async function settled(entries: () => Entry[]): Promise<Entry[]> {
  for (let i = 0; i < 100; i++) {
    const current = entries();
    if (current.some((entry) => entry.event === "stdin-closed")) return current;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return entries();
}

describe.each(["cli", "sdk"] as const)("listClaudeModels over %s", (driver) => {
  it("returns Claude Code's models from initialize without sending a prompt", async () => {
    const { options, entries } = setup(driver);
    await expect(listClaudeModels(options)).resolves.toEqual([
      {
        id: "default",
        resolvedModel: "offline-large-1",
        displayName: "Default (recommended)",
        description: "Offline default",
        effortLevels: ["low", "medium", "high", "xhigh", "max"],
      },
      { id: "offline-small-1", displayName: "Offline small", effortLevels: [] },
    ]);
    const log = await settled(entries);
    const start = log.find((entry) => entry.event === "start")!;
    expect(start).toMatchObject({
      apiKey: "sk-list-1",
      baseUrl: "http://127.0.0.1:9",
      claudeAiMcp: "0",
    });
    const packets = log.filter((entry) => entry.event === "packet");
    expect(packets.some((entry) => entry.type === "user")).toBe(false);
    expect(packets).toContainEqual({
      event: "packet",
      type: "control_request",
      subtype: "initialize",
    });
    expect(log.at(-1)).toEqual({ event: "stdin-closed" });
    const args = start.args as string[];
    expect(args).toContain("--strict-mcp-config");
    expect(settingSources(args)).toBe("");
  });

  it("passes the setting sources a session would use", async () => {
    const { options, entries } = setup(driver, { settingSources: ["user"] });
    await listClaudeModels(options);
    const args = (await settled(entries)).find(
      (entry) => entry.event === "start",
    )!.args as string[];
    expect(settingSources(args)).toBe("user");
  });

  it("gives Claude Code only the host's environment when inheritance is off", async () => {
    process.env.PCC_INHERITED = "leaked";
    try {
      const inherit = setup(driver);
      await listClaudeModels(inherit.options);
      expect(
        (await settled(inherit.entries)).find(
          (entry) => entry.event === "start",
        ),
      ).toMatchObject({ inherited: "leaked" });
      const isolated = setup(driver, {
        inheritEnvironment: false,
      });
      isolated.options.environment = {
        ...isolated.options.environment,
        PATH: process.env.PATH,
      };
      await listClaudeModels(isolated.options);
      expect(
        (await settled(isolated.entries)).find(
          (entry) => entry.event === "start",
        ),
      ).toMatchObject({ inherited: null });
    } finally {
      delete process.env.PCC_INHERITED;
    }
  });

  it("fails when Claude Code refuses or exits instead of answering", async () => {
    await expect(
      listClaudeModels(setup(driver, {}, { PCC_MODELS_MODE: "exit" }).options),
    ).rejects.toThrow();
    await expect(
      listClaudeModels(setup(driver, {}, { PCC_MODELS_MODE: "error" }).options),
    ).rejects.toThrow();
  });

  it("times out and stops Claude Code when it never answers", async () => {
    const { options, entries } = setup(
      driver,
      { timeoutMs: 300 },
      { PCC_MODELS_MODE: "silent" },
    );
    await expect(listClaudeModels(options)).rejects.toThrow(
      "Claude Code didn't list its models in time",
    );
    expect((await settled(entries)).at(-1)).toEqual({ event: "stdin-closed" });
  });

  it("stops when the host aborts", async () => {
    const controller = new AbortController();
    const { options } = setup(
      driver,
      { signal: controller.signal },
      { PCC_MODELS_MODE: "silent" },
    );
    const listing = listClaudeModels(options);
    setTimeout(() => controller.abort(new Error("host stopped")), 100);
    await expect(listing).rejects.toThrow("host stopped");
  });

  it("runs Claude Code through the host's spawn hook", async () => {
    const spawned: string[] = [];
    const spawnProcess: ProcessSpawner = (input) => {
      spawned.push(input.command);
      return spawn(input.command, input.args, {
        cwd: input.cwd,
        env: input.env,
        stdio: "pipe",
      });
    };
    const { options } = setup(driver, { spawnProcess });
    await expect(listClaudeModels(options)).resolves.toHaveLength(2);
    expect(spawned.length).toBe(1);
  });
});

describe("listClaudeModels with a spawner that forwards the abort signal", () => {
  it("reports the host's abort and kills a Claude Code that ignores SIGTERM", async () => {
    let child: ChildProcessWithoutNullStreams | undefined;
    const spawnProcess: ProcessSpawner = (input) => {
      child = spawn(input.command, input.args, {
        cwd: input.cwd,
        env: input.env,
        stdio: "pipe",
        signal: input.signal,
      });
      return child;
    };
    const controller = new AbortController();
    const { options, entries } = setup(
      "cli",
      { spawnProcess, signal: controller.signal },
      { PCC_MODELS_MODE: "stubborn" },
    );
    const listing = listClaudeModels(options);
    await new Promise((resolve) => setTimeout(resolve, 300));
    controller.abort(new Error("host stopped"));
    await expect(listing).rejects.toThrow("host stopped");
    expect(child!.signalCode).toBe("SIGKILL");
    expect(entries().map((entry) => entry.event)).toContain("sigterm-ignored");
  }, 10_000);
});

describe("listClaudeModels checks before starting Claude Code", () => {
  it("refuses a login that conflicts with environment credentials", async () => {
    const { options, entries } = setup("cli", {
      auth: { mode: "claude-login" },
    });
    options.environment = { ...options.environment, ANTHROPIC_API_KEY: "sk-x" };
    await expect(listClaudeModels(options)).rejects.toThrow(
      "ANTHROPIC_API_KEY",
    );
    expect(entries()).toEqual([]);
  });

  it("refuses an already aborted signal and a bad timeout", async () => {
    const { options, entries } = setup("cli");
    await expect(
      listClaudeModels({ ...options, signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    await expect(
      listClaudeModels({ ...options, timeoutMs: 0 }),
    ).rejects.toThrow("timeoutMs");
    expect(entries()).toEqual([]);
  });

  it("names a missing executable", async () => {
    await expect(
      listClaudeModels({
        driver: "cli",
        executable: join(scratch, "no-such-claude"),
        auth: { mode: "api-key", apiKey: "sk-list-1" },
      }),
    ).rejects.toThrow("Claude Code failed to start");
  });
});

describe("claudeModels", () => {
  it("keeps known effort levels only when the model takes effort", () => {
    expect(
      claudeModels([
        {
          value: "a",
          supportsEffort: true,
          supportedEffortLevels: ["low", "turbo", "max"],
        },
        { value: "b", supportedEffortLevels: ["low"] },
      ]),
    ).toEqual([
      { id: "a", displayName: "a", effortLevels: ["low", "max"] },
      { id: "b", displayName: "b", effortLevels: [] },
    ]);
  });

  it("rejects a missing list or a row without an id", () => {
    expect(() => claudeModels(undefined)).toThrow("no model list");
    expect(() => claudeModels([{ displayName: "x" }])).toThrow("without an id");
  });
});
