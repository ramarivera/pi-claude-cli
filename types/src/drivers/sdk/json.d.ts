import type { JsonObject, JsonValue } from "../../contracts/index.js";
export declare function jsonValue(value: unknown): JsonValue;
export declare function jsonObject(value: unknown): JsonObject;
/** Object-key order does not make equivalent callbacks conflict. */
export declare function fingerprint(value: unknown): string;
