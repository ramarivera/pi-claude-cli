import type { AuthConfig, DriverFactoryOptions } from "../../contracts/index.js";
/** The official runtime reads the selected login directory itself. */
export declare function sdkEnvironment(auth: AuthConfig, environment: DriverFactoryOptions["environment"], inheritEnvironment?: boolean): Record<string, string | undefined>;
