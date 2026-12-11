import type { AuthConfig, DriverKind, Effort, ProcessSpawner, RuntimeSettings } from "../contracts/index.js";
import type { SdkModule } from "./sdk/index.js";
/** One model the installed Claude Code offers to the given credentials. */
export interface ClaudeModel {
    /** What a session passes as its model: an alias such as `opus`, or a full id. */
    id: string;
    /** The full model id an alias currently resolves to, when Claude Code reports it. */
    resolvedModel?: string;
    displayName: string;
    description?: string;
    /** Empty when the model doesn't take an effort level. */
    effortLevels: readonly Effort[];
}
export interface ListClaudeModelsOptions {
    /** Same credentials a session would use; the list depends on the account. */
    auth: AuthConfig;
    /** Transport that starts Claude Code. Default `sdk`. */
    driver?: DriverKind;
    executable?: string;
    environment?: Readonly<Record<string, string | undefined>>;
    /** When false, Claude Code gets only `environment`. Default true. */
    inheritEnvironment?: boolean;
    cwd?: string;
    /** Settings Claude Code may read (an `availableModels` there narrows the list). Default none, as in sessions. */
    settingSources?: RuntimeSettings["settingSources"];
    spawnProcess?: ProcessSpawner;
    signal?: AbortSignal;
    /** Default 15 s. */
    timeoutMs?: number;
    /** Test seam for the sdk transport. */
    loadSdk?: () => Promise<Pick<SdkModule, "query">>;
}
/** Claude Code's model rows, checked and reduced to the fields a host uses. */
export declare function claudeModels(rows: unknown): ClaudeModel[];
/**
 * Lists the models the installed Claude Code offers, without sending a
 * prompt: Claude Code starts, answers its `initialize` control request, and
 * is closed. No model call is made.
 */
export declare function listClaudeModels(options: ListClaudeModelsOptions): Promise<ClaudeModel[]>;
