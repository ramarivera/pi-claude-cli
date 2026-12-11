/** One warning per component per process, shared across drivers/registrations. */
export declare function createVersionCheck(component: string, minimum: string, exclusiveMaximum: string): (version: string, environment?: NodeJS.ProcessEnv) => void;
