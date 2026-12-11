import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { registerOmpAdapter } from "../src/adapters/omp/index.js";

export default function ompExtension(api: ExtensionAPI): void {
  registerOmpAdapter(api);
}
export { registerOmpAdapter };
export type { OmpAdapterOptions } from "../src/adapters/omp/index.js";
export { readRuntimeConfiguration } from "./config.js";
export type { ConfigurationOptions, RuntimeConfiguration } from "./config.js";
export { listClaudeModels } from "../src/drivers/models.js";
export type {
  ClaudeModel,
  ListClaudeModelsOptions,
} from "../src/drivers/models.js";
