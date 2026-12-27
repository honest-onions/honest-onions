import { parseQuantity, termToBase } from "@honestonions/recipe-schema";

/**
 * Convert a rational for schedule arithmetic.
 * @experimental
 */
export const num = (r: { readonly n: bigint; readonly d: bigint }) => Number(r.n) / Number(r.d);

/**
 * Read the minimum, typical and maximum durations in whole seconds.
 * @experimental
 */
export function span(text: string): { min: number; typ: number; max: number | undefined } | undefined {
  let min = 0;
  let typ = 0;
  let max: number | undefined = 0;
  for (const t of parseQuantity(text).terms) {
    const b = termToBase(t);
    if (!b || b.key !== "time") return undefined;
    const lo = num(b.lo);
    const hi = b.hi ? num(b.hi) : lo;
    if (t.bound === ">=") {
      min += lo;
      typ += lo;
      max = undefined;
    } else if (t.bound === "<=") {
      typ += lo;
      if (max !== undefined) max += lo;
    } else {
      min += lo;
      typ += (lo + hi) / 2;
      if (max !== undefined) max += hi;
    }
  }
  return { min: Math.round(min), typ: Math.round(typ), max: max === undefined ? undefined : Math.round(max) };
}

/**
 * Typical duration in seconds, or zero for a non-time quantity.
 * @experimental
 */
export const seconds = (q: string) => span(q)?.typ ?? 0;
