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
  /** Additional requirements for each batch. Exclude the recipe's per_batch inputs. */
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
  /** Recipe declarations retain their expanded input path. Other needs belong to the op. */
  readonly consumables: readonly { product: string; qty: Quantity; input?: string }[];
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

interface BatchInput {
  readonly input: string;
  readonly product: string;
  readonly slot: string;
  readonly qty: Quantity;
}

/** Resolve a single op. Zero demand needs no plan and has no gaps. */
function batchCounts(req: CapacityRequirement, lib: Library, draws: readonly BatchInput[], gaps: string[]) {
  const { demand, usableCapacity } = req;
  const measured = point(demand);
  if (measured && cmp(demand.terms[0].lo, ZERO) === 0) return undefined;
  if (draws.some((d) => d.slot !== draws[0]?.slot)) {
    gaps.push("cannot use one fill limit for different batch slots");
    return undefined;
  }
  if (!measured) gaps.push("need a single scaled demand for batch planning");
  const items = new Set(req.items).size;
  if (!items) gaps.push("no equipment assigned for batching");
  const usable = point(usableCapacity) && !usableCapacity.terms[0].approx && cmp(usableCapacity.terms[0].lo, ZERO) > 0;
  if (!usable) gaps.push("need a known positive usable fill limit");

  const like = usable ? usableCapacity : (req.nominalCapacity ?? usableCapacity);
  if (!measured || !point(like)) return undefined;
  const facts =
    req.measured === "after"
      ? conversionsOf(lib, req.product, req.state, req.outputConversions).filter(
          (f) => isCanonicalQuantity(f.qty) && isCanonicalQuantity(f.equals),
        )
      : [];
  // Resolve precedence before checking precision. A ranged output can override a point density.
  const converted = convertQuantity(demand, like, facts, (f) => factSide(f.qty) && factSide(f.equals));
  if (!converted) {
    gaps.push(
      `demand ${formatQuantity(demand)} not comparable with ${formatQuantity(like)} for ${req.product} in the measured state`,
    );
    return undefined;
  }
  if (!usable || !items) return undefined;
  const ratio = quantityRatio(converted, like);
  if (!ratio) {
    gaps.push("cannot measure demand against the usable fill limit");
    return undefined;
  }
  const batches = ceil(ratio);
  return { demand: converted, batches, rounds: ceil(div(batches, rat(items))) };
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
): {
  plans: readonly CapacityPlan[];
  issues: readonly string[];
  /** Recipe requirements whose total is unknown. Keep the written rate for shopping. */
  unresolved?: readonly (BatchInput & { gaps: readonly string[] })[];
} {
  const plans: CapacityPlan[] = [];
  const issues: string[] = [];
  const unresolved: (BatchInput & { gaps: readonly string[] })[] = [];
  const declared = new Map<string, BatchInput>();
  for (const { path, node, perBatch } of exp.nodes) {
    if (perBatch && node.kind === "input")
      declared.set(path, { input: path, product: node.product, slot: perBatch.slot, qty: perBatch.qty });
  }
  for (const { path, node, inputs } of exp.nodes) {
    if (node.kind !== "op") continue;
    const req = requirements.get(path);
    const draws = inputs.flatMap(({ from }) => declared.get(from) ?? []);
    if (!req && !draws.length) continue;
    const gaps: string[] = [];
    if (!req)
      gaps.push(
        "need assigned equipment, a usable fill limit and the scaled input in fill units or a conversion for its measured state",
      );
    const counts = req && batchCounts(req, lib, draws, gaps);
    if (!counts) {
      if (gaps.length === 0) continue;
      for (const msg of gaps) issues.push(`${path}: ${msg}`);
      for (const draw of draws) unresolved.push({ ...draw, gaps });
      continue;
    }
    const total = (qty: Quantity) => scaleQuantity(qty, counts.batches);
    plans.push({
      path,
      ...counts,
      consumables: [
        ...draws.map(({ input, product, qty }) => ({ input, product, qty: total(qty) })),
        ...req.perBatch.map(({ product, qty }) => ({ product, qty: total(qty) })),
      ],
    });
  }
  return { plans, issues, ...(unresolved.length ? { unresolved } : {}) };
}
