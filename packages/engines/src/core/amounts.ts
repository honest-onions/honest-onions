import {
  type Quantity,
  type Rational,
  type StorageEntry,
  type Term,
  ONE,
  add,
  ceil,
  cmp,
  convertQuantity,
  displayQuantity,
  div,
  mul,
  parseQuantity,
  rat,
  sub,
  termToBase,
  toNumber,
} from "@honestonions/recipe-schema";
import { type Library, conversionsOf, lineage } from "./library.ts";
import { imputedStorageMax } from "./storage.ts";

/**
 * Whether a quantity gives a single value, which may be approximate.
 * @experimental
 */
export function isPointQuantity(q?: Quantity): q is { readonly terms: readonly [Term] } {
  const t = q?.terms[0];
  return !!t && q.terms.length === 1 && !t.bound && !t.hi;
}

/**
 * The count a Product's inputs round to ("1 {egg}"): its own, or the nearest ancestor's.
 * @experimental
 */
export function roundToOf(lib: Library, id: string): Quantity | undefined {
  for (const p of lineage(lib, id)) {
    const r = lib.products.get(p)?.round_to;
    if (r) return parseQuantity(r);
  }
  return undefined;
}

/**
 * An input's amount as the cook uses it: the nearest multiple of the Product's `round_to`, ties up,
 * never below one multiple. Amounts in other units, and Products without `round_to`, are returned as is.
 * @experimental
 */
export function roundToCount(lib: Library, product: string, q: Quantity): Quantity {
  return countRounding(lib, product, q).qty;
}

/**
 * The input count and its applicable Product increment, even if rounding left the count unchanged.
 * @experimental
 */
export function countRounding(lib: Library, product: string, q: Quantity): { qty: Quantity; increment?: Quantity } {
  const increment = roundToOf(lib, product);
  const step = increment?.terms[0];
  const [t] = q.terms;
  if (!increment || !t || q.terms.length !== 1 || !increment.terms.some((term) => term.unit === t.unit))
    return { qty: q };
  // Preserve the normal count calculation while keeping the whole increment
  // visible when a compound declaration mentions this unit in a later term.
  if (!step || t.unit !== step.unit || step.lo.n === 0n) return { qty: q, increment };
  const nearest = (r: Rational): Rational => {
    // floor(r / step + ½)
    const x = add(div(r, step.lo), rat(1, 2));
    const up = ceil(x);
    const n = cmp(up, x) === 0 ? up : sub(up, ONE);
    return mul(cmp(n, ONE) < 0 ? ONE : n, step.lo);
  };
  const lo = nearest(t.lo);
  const hi = t.hi && nearest(t.hi);
  const range = hi && cmp(hi, lo) !== 0 ? hi : undefined;
  if (cmp(lo, t.lo) === 0 && (t.hi === undefined || (range !== undefined && cmp(range, t.hi) === 0)))
    return { qty: q, increment };
  const rounded: Term = {
    approx: false,
    lo,
    ...(range ? { hi: range } : {}),
    ...(t.unit ? { unit: t.unit } : {}),
    ...(t.bound ? { bound: t.bound } : {}),
  };
  return { qty: { terms: [rounded] }, increment };
}

/** Pinches from this much up read as a measure (domain model › Quantities, units, and scaling). */
const PINCH_THRESHOLD = rat(1, 4);
const PINCH = "{pinch}";

/**
 * An amount of a Product as a cook reads it: pinches that reach ¼ tsp through the Product's facts
 * become teaspoons ("about ½ tsp"), and less than one pinch reads "1 pinch". Display only: stored and
 * expanded amounts stay exact. A Product with no pinch fact stays as written.
 * @experimental
 */
export function shownQuantity(lib: Library, product: string, q: Quantity): Quantity {
  const t = q.terms[0];
  if (!t || q.terms.length !== 1 || t.unit !== PINCH) return q;
  const tsp = convertQuantity(q, parseQuantity("1 [tsp_us]"), conversionsOf(lib, product))?.terms[0];
  if (!tsp) return q;
  if (cmp(tsp.hi ?? tsp.lo, PINCH_THRESHOLD) >= 0) return { terms: [{ ...tsp, approx: true }] };
  if (cmp(t.hi ?? t.lo, ONE) < 0) return parseQuantity(`1 ${PINCH}`);
  return q;
}

/**
 * {@link shownQuantity} as text.
 * @experimental
 */
export function displayAmount(lib: Library, product: string | undefined, q: Quantity): string {
  return displayQuantity(product === undefined ? q : shownQuantity(lib, product, q));
}

/**
 * Read the minimum, typical and maximum durations in whole seconds.
 * @experimental
 */
export function durationSpan(text: string): { min: number; typ: number; max: number | undefined } | undefined {
  let min = 0;
  let typ = 0;
  let max: number | undefined = 0;
  for (const t of parseQuantity(text).terms) {
    const b = termToBase(t);
    if (!b || b.key !== "time") return undefined;
    const lo = toNumber(b.lo);
    const hi = b.hi ? toNumber(b.hi) : lo;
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
 * One storage entry's limit in seconds, with the scheduler's default when no maximum was written.
 * @experimental
 */
export function limitOfEntry(entry: StorageEntry | undefined) {
  const max = entry?.max ?? imputedStorageMax(entry?.condition);
  return { max: durationSpan(max)?.typ ?? 0, imputed: entry?.max === undefined };
}

/**
 * Last draw that needs no named storage condition. Without an as-made entry only an immediate draw qualifies.
 * @experimental
 */
export function directDrawUntil(end: number, asMade: StorageEntry | undefined): number {
  return end + (asMade ? limitOfEntry(asMade).max : 0);
}

/**
 * The extra time from a state already reached in a shared batch, if both rows are timed.
 * Read both rows on the same basis (written rate for print, current amount for scheduling).
 * @experimental
 */
export function additionalDuration(
  table: Readonly<Record<string, string>>,
  reached: Readonly<Record<string, string>> | undefined,
  whole: ReturnType<typeof durationSpan>,
  read = durationSpan,
) {
  const by = table["by"];
  const prior = by === undefined ? undefined : reached?.[by];
  if (!whole || prior === undefined || table[prior] === undefined) return undefined;
  const done = read(table[prior]);
  if (!done) return undefined;
  const typ = Math.max(0, whole.typ - done.typ);
  return {
    min: Math.min(typ, Math.max(0, whole.min - done.min)),
    typ,
    max: whole.max === undefined || done.max === undefined ? undefined : Math.max(typ, whole.max - done.max),
  };
}
