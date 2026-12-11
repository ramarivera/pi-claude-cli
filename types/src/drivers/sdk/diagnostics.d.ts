import type { AuthConfig, RuntimeError } from "../../contracts/index.js";
export declare function sdkError(error: unknown, auth: AuthConfig, env: Readonly<Record<string, string | undefined>>, fallback: string): RuntimeError;
