import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { type ClaudeDriver, type DriverFactoryOptions } from "../../contracts/index.js";
/** Narrow public lifecycle seam for labelled offline transport doubles. */
export interface SdkQuery extends AsyncIterable<unknown> {
    interrupt(): Promise<unknown>;
    close(): void;
}
export type SdkQueryFactory = (params: {
    prompt: AsyncIterable<SDKUserMessage>;
    options: Options;
}) => SdkQuery;
export interface SdkModule {
    query: SdkQueryFactory;
}
export interface SdkDriverOptions extends DriverFactoryOptions {
    loadSdk?: () => Promise<SdkModule>;
    query?: SdkQueryFactory;
}
export declare function createSdkDriver(options?: SdkDriverOptions): ClaudeDriver;
