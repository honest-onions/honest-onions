import {
  type Interjection,
  type Quantity,
  isCanonicalQuantity,
  parseQuantity,
  termToBase,
  toNumber,
} from "@honestonions/recipe-schema";
import type { XNode } from "./expand.ts";
import { nodeOfRef } from "./graph.ts";
import { additionalDuration, durationSpan } from "./amounts.ts";

/**
 * Typical duration in seconds, or zero for a non-time quantity.
 * @experimental
 */
export const durationSeconds = (q: string) => durationSpan(q)?.typ ?? 0;

/** Seconds for this amount, counting only the additional time after a shared batch splits.
 * @experimental
 */
export function remainingDuration(
  x: XNode,
  d: string | Record<string, string>,
  byPath: ReadonlyMap<string, XNode>,
  issues?: string[],
) {
  if (typeof d === "string") return durationSpan(d);
  const by = d["by"];
  let text: string | undefined = d["batch"];
  if (by !== undefined) {
    const keys = Object.keys(d).filter((k) => k !== "by" && k !== "per" && k !== "batch" && k !== "overhead");
    const pick = x.state[by];
    text = pick !== undefined ? d[pick] : undefined;
    if (text === undefined) {
      issues?.push(`${x.path}: no duration for ${by}=${pick ?? "(unset)"}; using ${keys[0]}`);
      text = keys[0] === undefined ? undefined : d[keys[0]];
    }
  }
  if (text === undefined) return undefined;
  const read = (row: string) => durationOf(x, d, row, byPath, issues);
  const whole = read(text);
  return additionalDuration(d, x.reached, whole, read) ?? whole;
}

/** Seconds: typical (the middle of a range), min, and max (undefined when open-ended). */
function durationOf(
  x: XNode,
  d: Record<string, string>,
  row: string,
  byPath: ReadonlyMap<string, XNode>,
  issues?: string[],
) {
  const base = durationSpan(row);
  const per = d["per"];
  if (!base || per === undefined) return base;
  const amount = amountIn(x, parseQuantity(per), byPath);
  if (amount === undefined) {
    issues?.push(`${x.path}: no input to measure against ${per}; using one unit's time`);
    return base;
  }
  // Batched ("per" capacity with a "batch" time): whole batches, each with any "overhead" (unloading, reheating
  // the pan). Linear ("per" amount): proportional. Pipelining is applied after the ops are built.
  const batched = d["batch"] !== undefined;
  const k = batched ? Math.max(1, Math.ceil(amount - 1e-9)) : amount;
  const extra = (batched && d["overhead"] !== undefined && durationSpan(d["overhead"])) || { min: 0, typ: 0, max: 0 };
  return {
    min: Math.round((base.min + extra.min) * k),
    typ: Math.round((base.typ + extra.typ) * k),
    max: base.max === undefined || extra.max === undefined ? undefined : Math.round((base.max + extra.max) * k),
  };
}

/** The middle of a single-term quantity, in its measure's base unit. */
function mid(q: Quantity | "remainder" | undefined): { readonly key: string; readonly v: number } | undefined {
  const [term, ...rest] = q === undefined || q === "remainder" ? [] : q.terms;
  const b = term && !rest.length ? termToBase(term) : undefined;
  return b && { key: b.key, v: (toNumber(b.lo) + toNumber(b.hi ?? b.lo)) / 2 };
}

/**
 * How much an input draws, measured in `key`: its own amount, else its source's; else the declared yield
 * of the port it draws, or of the port that an earlier step's first input draws ("sear the salted cubes"
 * measures the trimmed cubes). Raw amounts further back don't count: they may be the pan's oil.
 */
function drawnAmount(e: XNode["inputs"][number], key: string, byPath: ReadonlyMap<string, XNode>): number | undefined {
  const source = byPath.get(nodeOfRef(e.from));
  const own = mid(e.qty !== undefined && e.qty !== "remainder" ? e.qty : source?.qty);
  if (own?.key === key) return own.v;
  // An edge's own amount in another measure is a share nobody can convert here.
  return e.qty === undefined || e.qty === "remainder" ? yieldOf(e.from, key, byPath) : undefined;
}

/** The declared yield behind a reference to a step, in `key`, scaled as the step is. */
function yieldOf(ref: string, key: string, byPath: ReadonlyMap<string, XNode>): number | undefined {
  const step = byPath.get(nodeOfRef(ref));
  if (step?.node.kind !== "op") return undefined;
  const port = ref.slice(step.path.length + 1);
  if (port) {
    const declared = step.node.out?.[port]?.["qty"];
    const m = typeof declared === "string" && isCanonicalQuantity(declared) ? mid(parseQuantity(declared)) : undefined;
    return m?.key === key ? m.v * toNumber(step.factor) : undefined;
  }
  const [main] = step.inputs;
  return main && (main.qty === undefined || main.qty === "remainder") ? yieldOf(main.from, key, byPath) : undefined;
}

/** How many `per` the op's first comparable input amounts to (middles of ranges).
 * @experimental
 */
export function amountIn(x: XNode, per: Quantity, byPath: ReadonlyMap<string, XNode>): number | undefined {
  const unit = mid(per);
  if (!unit || unit.v === 0) return undefined;
  for (const e of x.inputs) {
    const v = drawnAmount(e, unit.key, byPath);
    if (v !== undefined) return v / unit.v;
  }
  return undefined;
}

/** Seconds after an op's start at which the input enters, when the op takes `actual` seconds (`typical` as planned).
 * @experimental
 */
export function interjectionOffsets(interject: Interjection, typical: number, actual: number): number[] {
  const clamp = (s: number) => Math.min(actual, Math.max(0, Math.round(s)));
  if ("for" in interject) return [clamp(actual - durationSeconds(interject.for))];
  if ("every" in interject) {
    const every = durationSeconds(interject.every);
    if (every <= 0) return [];
    return Array.from({ length: Math.floor(typical / every) }, (_, i) => clamp((i + 1) * every));
  }
  const terms = parseQuantity(interject.at).terms;
  const share = terms.every((t) => t.unit === "%");
  const [term] = terms;
  if (share && term) return [clamp((typical * (toNumber(term.lo) + toNumber(term.hi ?? term.lo))) / 200)];
  return [clamp(durationSeconds(interject.at))];
}

const ADDITION_COST = 15;

/**
 * The food draw offset and the cook's scheduled start for every addition. Work due at
 * the very end still fits inside the step, even when the food enters at the end.
 * @experimental
 */
export function additionTimes(interject: Interjection, typical: number, start: number, end: number) {
  const cost = interject.cost === undefined ? ADDITION_COST : durationSeconds(interject.cost);
  return interjectionOffsets(interject, typical, end - start).map((point) => ({
    point,
    at: Math.max(start, Math.min(start + point, end - cost)),
    cost,
  }));
}
