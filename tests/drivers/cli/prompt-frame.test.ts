import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { promptFrame } from "../../../src/drivers/cli/framing.js";

describe("CLI prompt correlation at the wire limit", () => {
  const uuid = randomUUID();
  const max = 1024 * 1024;
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) + 1;
  const content = (text: string) => [{ type: "text", text }];
  const overhead = size(
    promptFrame(content(""), undefined, undefined, undefined, {}),
  );
  it("keeps all user bytes when only the optional identifier would overflow", () => {
    const cancelPrompt = vi.fn();
    const text = "é" + "x".repeat(max - overhead - 2);
    const frame = promptFrame(content(text), undefined, undefined, uuid, {
      cancelPrompt,
    });
    expect(size(frame)).toBe(max);
    expect(frame.message.content).toEqual(content(text));
    expect(frame).not.toHaveProperty("uuid");
    expect(cancelPrompt).toHaveBeenCalledOnce();
  });
  it("retains the ID when it fits exactly and never strips a steering receipt", () => {
    const cancelPrompt = vi.fn();
    const bytes = size(
      promptFrame(content(""), undefined, undefined, uuid, {}),
    );
    const exact = promptFrame(
      content("x".repeat(max - bytes)),
      undefined,
      undefined,
      uuid,
      { cancelPrompt },
    );
    expect(size(exact)).toBe(max);
    expect(exact).toHaveProperty("uuid", uuid);
    const steering = promptFrame(
      content("x".repeat(max)),
      "next",
      uuid,
      undefined,
      { cancelPrompt },
    );
    expect(steering).toHaveProperty("uuid", uuid);
    expect(size(steering)).toBeGreaterThan(max);
    expect(cancelPrompt).not.toHaveBeenCalled();
  });
});
