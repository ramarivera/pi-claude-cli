import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { NativeToolPolicy } from "../../../src/contracts/index.js";
vi.mock(
  "@oh-my-pi/pi-utils",
  async () => import("@oh-my-pi/pi-utils/fetch-retry"),
);
vi.mock("@oh-my-pi/pi-ai", async () => {
  const native = await import("@oh-my-pi/pi-ai/utils/event-stream");
  return {
    getBundledModels: () => [],
    createAssistantMessageEventStream: native.createAssistantMessageEventStream,
  };
});
vi.mock("@oh-my-pi/pi-coding-agent", () => ({ VERSION: "18.20.0" }));
const configured = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock("../../../entrypoints/runtime.js", async (original) => ({
  ...(await original<typeof import("../../../entrypoints/runtime.js")>()),
  createConfiguredRuntime: vi.fn(async (...args: unknown[]) => {
    configured.calls.push(args);
    return {
      streamRound: vi.fn(),
      invalidate: vi.fn(),
      close: vi.fn(),
      closeAll: vi.fn(),
    };
  }),
}));
import { registerOmpAdapter } from "../../../src/adapters/omp/index.js";
import { OmpLifecycle } from "../../../src/adapters/omp/lifecycle.js";

describe("OMP native tool policy option", () => {
  it("hands the host's policy to the configured runtime", async () => {
    const factories: (() => Promise<unknown>)[] = [];
    vi.spyOn(OmpLifecycle.prototype, "register").mockImplementation(function (
      this: OmpLifecycle,
    ) {
      factories.push(
        (this as unknown as { factory: () => Promise<unknown> }).factory,
      );
    });
    const policy: NativeToolPolicy = () => ({ behavior: "allow" });
    const api = {
      registerProvider: vi.fn(),
      on: vi.fn(),
    } as unknown as ExtensionAPI;
    registerOmpAdapter(api, { nativeToolPolicy: policy });
    await factories[0]?.();
    expect(configured.calls[0]?.[1]).toEqual({ nativeToolPolicy: policy });
  });
});
