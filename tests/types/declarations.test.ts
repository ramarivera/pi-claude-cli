import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const tsc = join(root, "node_modules", ".bin", "tsc");
const scratch = mkdtempSync(join(tmpdir(), "pcc-types-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)))
    .sort();
}

function run(args: string[], cwd: string): { code: number; output: string } {
  try {
    return {
      code: 0,
      output: execFileSync(tsc, args, { cwd, encoding: "utf8" }),
    };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string };
    return { code: failed.status ?? 1, output: failed.stdout ?? "" };
  }
}

/** A consumer project with the package installed the way a registry install lays it out. */
function consumer(compilerOptions: Record<string, unknown>): string {
  const directory = mkdtempSync(join(scratch, "consumer-"));
  const installed = join(directory, "node_modules", "@ramarivera", "pi-claude-cli");
  mkdirSync(installed, { recursive: true });
  cpSync(join(root, "package.json"), join(installed, "package.json"));
  cpSync(join(root, "types"), join(installed, "types"), { recursive: true });
  for (const dependency of [
    "@oh-my-pi",
    "@anthropic-ai",
    "@modelcontextprotocol",
    "@earendil-works",
    "@types",
  ]) {
    const source = join(root, "node_modules", dependency);
    if (existsSync(source))
      symlinkSync(source, join(directory, "node_modules", dependency));
  }
  writeFileSync(
    join(directory, "tsconfig.json"),
    JSON.stringify({ compilerOptions, include: ["consumer.ts"] }),
  );
  writeFileSync(
    join(directory, "consumer.ts"),
    `import ompExtension, {
  readRuntimeConfiguration,
  registerOmpAdapter,
  type OmpAdapterOptions,
} from "@ramarivera/pi-claude-cli/omp";
import piExtension from "@ramarivera/pi-claude-cli";
import { createClaudeEventNormalizer, createClaudeRuntime } from "@ramarivera/pi-claude-cli/core";
import { createCliDriver } from "@ramarivera/pi-claude-cli/cli";
import { createSdkDriver } from "@ramarivera/pi-claude-cli/sdk";
import type { HostToolResult, NativeToolPolicy } from "@ramarivera/pi-claude-cli/contracts";

const policy: NativeToolPolicy = ({ owner }) =>
  owner === "claude" ? { behavior: "allow" } : { behavior: "deny", message: "no" };
const options: OmpAdapterOptions = {
  configuration: readRuntimeConfiguration({}, { auth: "host" }),
  nativeToolPolicy: policy,
  nativeToolCalls: "visible",
  toolMode: () => "read-only",
  auth: () => ({ mode: "claude-login" }),
};
const result: HostToolResult = {
  toolCallId: "t",
  toolName: "x",
  content: [{ type: "text", text: "ok" }],
  isError: false,
};
const runtime = createClaudeRuntime({
  driver: createCliDriver({ normalizerFactory: createClaudeEventNormalizer }),
});
export {
  ompExtension,
  piExtension,
  registerOmpAdapter,
  createSdkDriver,
  options,
  result,
  runtime,
};
`,
  );
  return directory;
}

/** The strictest common consumer flags, on top of `strict`. */
const strictConsumer = {
  target: "ES2022",
  lib: ["ES2023", "DOM"],
  module: "ESNext",
  moduleResolution: "Bundler",
  moduleDetection: "force",
  verbatimModuleSyntax: true,
  isolatedModules: true,
  noEmit: true,
  strict: true,
  noUncheckedIndexedAccess: true,
  noImplicitOverride: true,
  noFallthroughCasesInSwitch: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  exactOptionalPropertyTypes: true,
  types: ["node"],
};

describe("shipped type declarations", () => {
  it("match a fresh build of the sources", () => {
    const fresh = join(scratch, "fresh");
    const build = run(
      ["-p", "tsconfig.types.json", "--outDir", fresh],
      root,
    );
    expect(build.output).toBe("");
    expect(build.code).toBe(0);
    const shipped = join(root, "types");
    expect(files(shipped)).toEqual(files(fresh));
    for (const file of files(fresh))
      expect(
        readFileSync(join(shipped, file), "utf8"),
        `types/${file} is stale: run npm run build:types`,
      ).toBe(readFileSync(join(fresh, file), "utf8"));
  }, 60_000);

  it("point every package export at a shipped declaration", () => {
    const manifest = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    ) as {
      types: string;
      files: string[];
      exports: Record<string, { types: string; default: string }>;
    };
    expect(manifest.files).toContain("types");
    expect(existsSync(join(root, manifest.types))).toBe(true);
    for (const [path, target] of Object.entries(manifest.exports)) {
      expect(Object.keys(target), path).toEqual(["types", "default"]);
      expect(existsSync(join(root, target.types)), target.types).toBe(true);
      expect(target.types).toBe(
        `./types/${target.default.slice(2).replace(/\.ts$/, ".d.ts")}`,
      );
    }
  });

  it("type-check in a strict consumer project that skips library checks", () => {
    const result = run(
      ["-p", "tsconfig.json"],
      consumer({ ...strictConsumer, skipLibCheck: true }),
    );
    expect(result.output).toBe("");
    expect(result.code).toBe(0);
  }, 60_000);

  it("contain no errors of their own when library checks are on", () => {
    const result = run(
      ["-p", "tsconfig.json"],
      consumer({ ...strictConsumer, skipLibCheck: false }),
    );
    const own = result.output
      .split("\n")
      .filter((line) => line.includes("@ramarivera/pi-claude-cli/"));
    expect(own).toEqual([]);
  }, 60_000);
});
