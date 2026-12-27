import type { StorageEntry } from "@honestonions/recipe-schema";
import { span, seconds } from "./duration.ts";

/**
 * A storage limit in seconds and whether the scheduler inferred it.
 * @experimental
 */
export interface Limit {
  readonly max: number | undefined;
  readonly imputed: boolean;
}

/**
 * Use the as-made limit if present. Otherwise use the most lenient condition.
 * The defaults follow USDA FSIS guidance on the danger zone, leftovers and freezer quality.
 * @experimental
 */
export function limitOf(storage: readonly StorageEntry[] | undefined): Limit {
  if (!storage) return limitOfEntry(undefined);
  const asMade = storage.find((s) => !s.condition);
  return asMade ? limitOfEntry(asMade) : longest(storage.map(limitOfEntry));
}

/** A limit that is there: every storage entry has one, written or imputed. */
interface Kept extends Limit {
  readonly max: number;
}

/**
 * One entry's limit: its `max`, else the imputed one.
 * @experimental
 */
export const limitOfEntry = (s: StorageEntry | undefined): Kept =>
  s?.max !== undefined ? { max: seconds(s.max), imputed: false } : { max: IMPUTED(s?.condition), imputed: true };

const longest = (limits: readonly Kept[]): Kept =>
  limits.reduce((best, l) => (l.max > best.max || (l.max === best.max && best.imputed && !l.imputed) ? l : best), {
    max: 0,
    imputed: true,
  });

/**
 * What a listed condition adds over the as-made entry: its longest limit, when that is longer. A condition with
 * no `max` counts only if it imputes more than the out-of-refrigeration 2 hours.
 * @experimental
 */
export function aheadOf(storage: readonly StorageEntry[] | undefined): Limit | undefined {
  const asMade = storage?.find((s) => !s.condition);
  if (!storage || !asMade) return undefined;
  const listed = storage.filter(
    (s) => s.condition && (s.max !== undefined || IMPUTED(s.condition) > IMPUTED(undefined)),
  );
  if (!listed.length) return undefined;
  const best = longest(listed.map(limitOfEntry));
  return best.max > limitOfEntry(asMade).max ? best : undefined;
}

const IMPUTED = (condition: string | undefined): number =>
  condition && /fridge|refrigerat/i.test(condition)
    ? 3 * 86400
    : condition && /freez/i.test(condition)
      ? 3 * 2629800
      : 2 * 3600;

/**
 * Both placement passes use the same timing and attention for a storage step.
 * @experimental
 */
export function storageStep(path: string, entry: StorageEntry, which: "enter" | "exit") {
  const written = entry[which];
  if (!written) return undefined;
  const time = written.time;
  const d = typeof time?.duration === "string" ? span(time.duration) : undefined;
  const attention = !time ? "active" : typeof time.attention === "string" ? time.attention : time.attention.class;
  return {
    written,
    node: `${path}:${which}`,
    dur: d?.min ?? 0,
    range: { min: d?.min ?? 0, max: d?.max },
    load: attention === "active" ? 100 : 0,
    safe: attention === "passive",
  };
}

/**
 * Sum the minimum durations of both storage steps.
 * @experimental
 */
export const stepsTime = (s: StorageEntry): number =>
  [s.enter, s.exit].reduce(
    (sum, step) => sum + (typeof step?.time?.duration === "string" ? (span(step.time.duration)?.min ?? 0) : 0),
    0,
  );
