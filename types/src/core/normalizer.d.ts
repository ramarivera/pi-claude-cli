import type { ClaudeEventNormalizer, ClaudeEventNormalizerOptions } from "../contracts/index.js";
/** Version-neutral envelope parsing shared by CLI and SDK. Never infers an MCP park. */
export declare function createClaudeEventNormalizer(options: ClaudeEventNormalizerOptions): ClaudeEventNormalizer;
