import { durationSpan as span } from "../core/index.ts";

export { toNumber as num } from "@honestonions/recipe-schema";
export { span };

/**
 * Typical duration in seconds, or zero for a non-time quantity.
 * @experimental
 */
export const seconds = (q: string) => span(q)?.typ ?? 0;
