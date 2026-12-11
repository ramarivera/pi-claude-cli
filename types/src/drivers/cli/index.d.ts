import type { ClaudeDriver, DriverFactoryOptions } from "../../contracts/index.js";
export declare const MINIMUM_CLAUDE_VERSION = "2.1.285";
export declare const SUPPORTED_CLAUDE_RANGE = ">=2.1.285 <2.2.0";
/** Current-only CLI transport. Composition must inject the shared event normalizer. */
export declare function createCliDriver(options?: DriverFactoryOptions): ClaudeDriver;
