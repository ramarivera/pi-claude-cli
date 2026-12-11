import type { HistoryInvalidationReason, ResumePlan, SessionIdentity } from "./index.js";
export interface ResumeAvailability {
    /** IDs attest actual owned resident state or independently verified persistence. */
    residentSessionId?: string;
    persistedSessionId?: string;
    invalidated?: HistoryInvalidationReason;
    /** Hashes of native assistant output/results core already reconciled with Claude. */
    acknowledgedAppendDigests?: readonly string[];
}
/** A pure decision: no disk probing, input replay, process creation or hidden caches. */
export declare function resolveResumePlan(previous: SessionIdentity | undefined, next: SessionIdentity, availability: ResumeAvailability): ResumePlan;
