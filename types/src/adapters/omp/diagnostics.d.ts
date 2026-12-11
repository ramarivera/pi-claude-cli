import type { ClaudeDriverEvent } from "../../contracts/index.js";
export declare function diagnosticId(value: unknown): string | undefined;
/** Metadata-only native diagnostics; raw observation payloads never cross this bus. */
export declare function projectOmpDiagnostic(event: ClaudeDriverEvent): Extract<ClaudeDriverEvent, {
    type: "observation";
}> | undefined;
