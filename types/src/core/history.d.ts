import type { HostRoundRequest, PromptMessage, SessionIdentity, TranscriptMessage, UserContent } from "../contracts/index.js";
export declare function digest(value: unknown): string;
export declare function messageDigest(message: TranscriptMessage): string;
export declare function currentPrompt(request: HostRoundRequest): readonly UserContent[] | undefined;
export declare function precedingHistory(request: HostRoundRequest): readonly TranscriptMessage[];
export declare function currentPromptMessages(request: HostRoundRequest): readonly PromptMessage[];
export declare function identity(request: HostRoundRequest, driver: SessionIdentity["driver"], messages?: readonly TranscriptMessage[]): SessionIdentity;
