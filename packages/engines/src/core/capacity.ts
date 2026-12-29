import {
  type Conversion,
  type Quantity,
  type Rational,
  type Term,
  ZERO,
  ceil,
  cmp,
  convertQuantity,
  div,
  formatQuantity,
  isCanonicalQuantity,
  measureKey,
  parseQuantity,
  quantityRatio,
  rat,
  scaleQuantity,
} from "@honestonions/recipe-schema";
import { isPointQuantity } from "./amounts.ts";
import type { Expansion } from "./expand.ts";
import { type Library, conversionsOf } from "./library.ts";

/**
 * One operation's scaled demand and the interchangeable items assigned for this Cook.
 * @experimental
 */
export interface CapacityRequirement {
  readonly product: string;
  /** The total amount to process, already scaled, in the state actually measured. */
  readonly demand?: Quantity;
  readonly measured: "before" | "after";
  readonly state?: Readonly<Record<string, string>>;
  readonly outputConversions?: readonly Conversion[];
  /** Physical item ids available concurrently, all with the same usable fill limit. */
  readonly items: readonly string[];
  readonly usableCapacity?: Quantity;
  /** Only identifies the measure for diagnostics when the usable fill limit is missing. */
  readonly nominalCapacity?: Quantity;
  readonly perBatch: readonly { product: string; qty: Quantity }[];
}

/**
 * A selected operation's demand in fill units and consumption across all its batches.
 * @experimental
 */
export interface CapacityPlan {
  readonly path: string;
  readonly demand: Quantity;
  readonly batches: Rational;
  /** Minimum rounds if each distinct assigned item handles one batch at a time. */
  readonly rounds: Rational;
  readonly consumables: readonly { product: string; qty: Quantity }[];
}

function point(q?: Quantity): q is { readonly terms: readonly [Term] } {
  if (!isPointQuantity(q) || cmp(q.terms[0].lo, ZERO) < 0) return false;
  const key = measureKey(q.terms[0]);
  return key === "mass" || key === "volume" || key === "count" || key.startsWith("named:");
}

// The general converter reads the first term's lower value. A range cannot establish a fill ratio.
function factSide(text: string): boolean {
  return point(parseQuantity(text));
}

/**
 * Count batches and declared consumables for active ops, keyed by expanded path.
 * Unresolved operations have issues instead of a guessed batch count. This does not reserve equipment.
 * @experimental
 */
export function planCapacityBatches(
  exp: Expansion,
  lib: Library,
  requirements: ReadonlyMap<string, CapacityRequirement>,
): { plans: readonly CapacityPlan[]; issues: readonly string[] } {
  const plans: CapacityPlan[] = [];
  const issues: string[] = [];
  for (const { path, node } of exp.nodes) {
    const req = requirements.get(path);
    if (!req || node.kind !== "op") continue;
    const { demand, usableCapacity } = req;
    if (!point(demand)) {
      issues.push(`${path}: need a single scaled demand for batch planning`);
      continue;
    }
    if (cmp(demand.terms[0].lo, ZERO) === 0) continue;
    const items = new Set(req.items).size;
    if (!items) issues.push(`${path}: no equipment assigned for batching`);
    const usable =
      point(usableCapacity) && !usableCapacity.terms[0].approx && cmp(usableCapacity.terms[0].lo, ZERO) > 0;
    if (!usable) issues.push(`${path}: need a known positive usable fill limit`);

    const like = usableCapacity ?? req.nominalCapacity;
    if (!point(like)) continue;
    const facts =
      req.measured === "after"
        ? conversionsOf(lib, req.product, req.state, req.outputConversions).filter(
            (f) => isCanonicalQuantity(f.qty) && isCanonicalQuantity(f.equals),
          )
        : [];
    // Resolve precedence before checking precision. A ranged output can override a point density.
    const converted = convertQuantity(demand, like, facts, (f) => factSide(f.qty) && factSide(f.equals));
    if (!converted) {
      issues.push(
        `${path}: demand ${formatQuantity(demand)} not comparable with ${formatQuantity(like)} for ${req.product} in the measured state`,
      );
      continue;
    }
    if (!usable || !items) continue;
    const ratio = quantityRatio(converted, like);
    if (!ratio) {
      issues.push(`${path}: cannot measure demand against the usable fill limit`);
      continue;
    }
    const batches = ceil(ratio);
    plans.push({
      path,
      demand: converted,
      batches,
      rounds: ceil(div(batches, rat(items))),
      consumables: req.perBatch.map(({ product, qty }) => ({ product, qty: scaleQuantity(qty, batches) })),
    });
  }
  return { plans, issues };
}
