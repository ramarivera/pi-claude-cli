import type { ClaudeRuntime, NativeToolPolicy } from "../src/contracts/index.js";
import { type RuntimeConfiguration } from "./config.js";
export { readRuntimeConfiguration } from "./config.js";
export type { ConfigurationOptions, RuntimeConfiguration } from "./config.js";
/** Dynamic driver imports keep the Pi CLI entrypoint free of OMP and SDK setup. */
export declare function createConfiguredRuntime(configuration?: RuntimeConfiguration, host?: {
    nativeToolPolicy?: NativeToolPolicy;
}): Promise<ClaudeRuntime>;
