import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type RuntimeConfiguration } from "../../../entrypoints/runtime.js";
import type { ClaudeRuntime } from "../../contracts/index.js";
export declare const PROVIDER_ID = "pi-claude-cli";
export declare const SUPPORTED_PI_VERSION = "0.99.1";
export declare const SUPPORTED_PI_RANGE = ">=0.99.1 <0.100.0";
export declare const assertPiVersion: (version: string, environment?: NodeJS.ProcessEnv) => void;
export interface PiAdapterOptions {
    configuration?: RuntimeConfiguration;
    runtimeFactory?: (configuration: RuntimeConfiguration) => Promise<ClaudeRuntime>;
}
export declare function registerPiAdapter(pi: ExtensionAPI, options?: PiAdapterOptions): void;
