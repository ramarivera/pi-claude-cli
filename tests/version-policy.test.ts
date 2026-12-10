import { afterEach, expect, it, vi } from "vitest";
import {
  compareStableVersions,
  createVersionCheck,
  parseClaudeVersionOutput,
} from "../src/version-policy.js";

afterEach(() => vi.restoreAllMocks());
it.each([
  ["garbage", "2.0.0"],
  ["1.0.0", "garbage"],
  ["1.0.0", "1.0.0"],
  ["2.0.0", "1.0.0"],
])("rejects invalid policy %s to %s", (minimum, maximum) => {
  expect(() => createVersionCheck("fixture", minimum, maximum)).toThrow(
    "Invalid supported version range",
  );
});
it.each(["1.0.0-rc.1", "1.0.0+build", "1.0.9007199254740992"])(
  "rejects unsupported version syntax %s",
  (version) => {
    expect(() =>
      createVersionCheck("fixture", "1.0.0", "2.0.0")(version, {}),
    ).toThrow("malformed stable release version");
  },
);
it("compares numerically across patch, minor, and major boundaries", () => {
  const check = createVersionCheck("fixture", "2.9.9", "3.0.0");
  expect(() => check("1.99.999", {})).toThrow("requires fixture 2.9.9");
  expect(() => check("2.8.999", {})).toThrow("requires fixture 2.9.9");
  expect(() => check("2.9.10", {})).not.toThrow();
  expect(() => check("2.10.0", {})).not.toThrow();
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  check("3.0.0", { PI_CLAUDE_CLI_STRICT_VERSION: "0" });
  check("4.0.0", {});
  expect(warning).toHaveBeenCalledOnce();
  expect(() => check("3.0.0", { PI_CLAUDE_CLI_STRICT_VERSION: "1" })).toThrow(
    "strict version mode",
  );
});
it("parses official Claude --version output and compares stable triplets", () => {
  expect(parseClaudeVersionOutput("2.1.285 (Claude Code)\n")).toBe("2.1.285");
  expect(parseClaudeVersionOutput("2.1.341")).toBe("2.1.341");
  expect(parseClaudeVersionOutput("02.1.285 (Claude Code)")).toBeUndefined();
  expect(parseClaudeVersionOutput("banner\n2.1.285")).toBeUndefined();
  expect(compareStableVersions("2.1.285", "2.1.326")).toBeLessThan(0);
  expect(compareStableVersions("2.1.326", "2.1.326")).toBe(0);
  expect(compareStableVersions("2.1.332", "2.1.326")).toBeGreaterThan(0);
  expect(() => compareStableVersions("bad", "2.1.326")).toThrow(
    "Invalid stable release version comparison",
  );
});
