import type { AuthConfig, DriverFactoryOptions, DriverKind, RuntimeSettings } from "../src/contracts/index.js";
export interface RuntimeConfiguration {
    driver: DriverKind;
    auth: AuthConfig;
    settings: RuntimeSettings;
    driverOptions: DriverFactoryOptions;
}
type Environment = Readonly<Record<string, string | undefined>>;
export interface ConfigurationOptions {
    /**
     * `host`: an embedding host supplies credentials per round through an auth
     * provider, so `PI_CLAUDE_AUTH`, `ANTHROPIC_API_KEY` and `ANTHROPIC_BASE_URL`
     * aren't read here. The returned `auth` is then only a placeholder the
     * adapter never sends to a driver.
     */
    auth?: "environment" | "host";
}
/** Both entrypoints share transport configuration; neither host's OAuth is read. */
export declare function readRuntimeConfiguration(env?: Environment, options?: ConfigurationOptions): RuntimeConfiguration;
export {};
