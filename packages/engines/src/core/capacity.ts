import {
  type Conversion,
  type Quantity,
  type Rational,
  type Term,
  ONE,
  ZERO,
  add,
  ceil,
  cmp,
  compareQuantities,
  div,
  formatQuantity,
  formatRational,
  quantityRatio,
  rat,
  scaleQuantity,
} from "@honestonions/recipe-schema";
import { type EquipmentRegistry, type ResolvedEquipment, canServe, slotTypes } from "./equipment.ts";
import type { Expansion, XEdge, XNode } from "./expand.ts";
import { nodeOfRef } from "./graph.ts";
import { type Library, conversionsOf } from "./library.ts";
import { convertBatchQuantity, declaredPortQuantity, isBatchQuantity as point, scaled } from "./scaling.ts";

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
 * A Cook's assignments for one expanded operation. A missing assignment or usable limit leaves its total unknown.
 * @experimental
 */
export interface CookBatchBinding {
  /** Local equipment slot in this operation's uses. */
  readonly slot: string;
  /** Expanded path of the input whose scaled draw is the demand to process. */
  readonly from: string;
  /** Omit while the Cook has yet to assign the batches. The total remains unknown. */
  readonly assignments?: readonly {
    /** One-based batch number, including a partial final batch. */
    readonly batch: number;
    /** Zero-based row in this Cook's snapshot and unit within that row's count. */
    readonly row: number;
    readonly unit: number;
    /** Known usable limit for this item and operation. Never derive this from nominal volume or holds. */
    readonly usableCapacity?: Quantity;
  }[];
  /** Additional needs only, excluding the recipe's per_batch inputs. */
  readonly perBatch?: CapacityRequirement["perBatch"];
}

/**
 * The inventory saved for a Cook and the bindings keyed by expanded operation path.
 * @experimental
 */
export interface CookBatchBindings {
  readonly registry: EquipmentRegistry;
  readonly kitchen?: ResolvedEquipment;
  /** True only for a confirmed inventory. A fallback template or unknown provenance does not qualify. */
  readonly confirmed: boolean;
  readonly operations: ReadonlyMap<string, CookBatchBinding>;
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

function usableFill(q?: Quantity): q is { readonly terms: readonly [Term] } {
  return point(q) && !q.terms[0].approx && cmp(q.terms[0].lo, ZERO) > 0;
}

interface BatchInput {
  readonly input: string;
  readonly product: string;
  readonly slot: string;
  readonly qty: Quantity;
}

// An explicit draw from an op can be measured in fill units without knowing a Product.
type BatchMeasure = Partial<
  Pick<CapacityRequirement, "demand" | "product" | "measured" | "state" | "outputConversions">
>;

/** Check portions against their source with the same facts used to compare demand to fill. */
function inUnits(measure: BatchMeasure, lib: Library, like: Quantity): Quantity | undefined {
  const { demand, product, measured, state, outputConversions } = measure;
  if (!point(demand)) return undefined;
  const facts = product && measured === "after" ? conversionsOf(lib, product, state, outputConversions) : [];
  return convertBatchQuantity(demand, like, facts);
}

// The Cook needs details to repair an assignment. The household shopping list only needs the reason.
type BatchGap = string | { issue: string; shopping: string };

/** Resolve a single op. Zero demand needs no plan and has no gaps. */
function batchCounts(
  req: BatchMeasure & Pick<CapacityRequirement, "items" | "usableCapacity" | "nominalCapacity">,
  lib: Library,
  draws: readonly BatchInput[],
  gaps: BatchGap[],
) {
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
  const usable = usableFill(usableCapacity);
  if (!usable) gaps.push("need a known positive usable fill limit");

  const like = usable ? usableCapacity : (req.nominalCapacity ?? usableCapacity);
  if (!measured || !point(like)) return undefined;
  const converted = inUnits(req, lib, like);
  if (!converted) {
    gaps.push({
      issue:
        `demand ${formatQuantity(demand)} not comparable with ${formatQuantity(like)}` +
        (req.product ? ` for ${req.product} in the measured state` : " without a measured Product"),
      shopping: "demand and usable fill limit are not comparable in the measured state",
    });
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
) {
  return planBatches(exp, (step, draws, gaps) => {
    const req = requirements.get(step.path);
    if (!req) {
      if (draws.length)
        gaps.push(
          "need assigned equipment, a usable fill limit and the scaled input in fill units or a conversion for its measured state",
        );
      return undefined;
    }
    return { counts: batchCounts(req, lib, draws, gaps), perBatch: req.perBatch };
  });
}

/**
 * Check one explicit assignment per full or partial batch against the Cook's confirmed equipment.
 * Rounds are a lower bound from item reuse. This neither selects items nor reserves them in a schedule.
 * @experimental
 */
export function planCookBatches(exp: Expansion, lib: Library, bindings: CookBatchBindings) {
  const inputs = checkedInputs(exp, lib);
  return planBatches(exp, (step, draws, gaps) => {
    const binding = bindings.operations.get(step.path);
    if (!binding) {
      if (draws.length) gaps.push("need a scaled input and an explicit item with a usable fill limit for each batch");
      return undefined;
    }
    const counts = assignedCounts(step, inputs, lib, bindings, binding, draws, gaps);
    return { counts, perBatch: binding.perBatch ?? [], slot: binding.slot };
  });
}

// An operation can supply a measured portion without a declared yield. A byproduct
// needs its own draw and cannot borrow the primary Product's conversion facts.
type Supply = BatchMeasure & {
  readonly origin?: "operation" | "byproduct";
  /** The recipe measures its own ingredient before preparing the selected Product. */
  readonly localPreparation?: boolean;
};

interface Allocation {
  readonly ref: string;
  readonly measure: Supply;
  readonly parent?: Allocation;
  /** An unqualified reference to several outputs could draw from any of them. */
  readonly possiblePorts?: readonly string[];
}

/** Resolve the supply key and the amount together, before following any forwarded draws. */
function sourceAllocation(source: XNode, ref: string): Allocation | undefined {
  const { node, path } = source;
  if (source.uncertainQty || (source.exact && !point(source.exact))) return undefined;
  if (node.kind === "op") {
    const ports = ref === path ? Object.keys(node.out ?? {}) : [ref.slice(path.length + 1)];
    if (ports.length > 1) return { ref: path, measure: { origin: "operation" }, possiblePorts: ports };
    const [port] = ports;
    if (port === undefined) return { ref: path, measure: { origin: "operation" } };
    if (!node.out || !Object.hasOwn(node.out, port)) return undefined;
    const declared = declaredPortQuantity(node, port);
    if (!declared && Object.hasOwn(node.out[port] ?? {}, "qty")) return undefined;
    return {
      ref: `${path}.${port}`,
      measure: {
        origin: "operation",
        ...(declared ? { demand: scaled(declared, source.factor, source.approxScale === true) } : {}),
      },
    };
  }
  if (node.kind === "choice" && !source.product && !source.blend?.length) return undefined;
  return {
    ref,
    measure: {
      ...(source.qty ? { demand: source.qty } : {}),
      ...(source.product ? { product: source.product } : {}),
      ...(node.kind === "input" && !node.open && node.measured === "before" ? { localPreparation: true } : {}),
      ...("measured" in node && node.measured ? { measured: node.measured } : {}),
      ...(source.measuredState ? { state: source.measuredState } : {}),
    },
  };
}

/** An explicit measure can establish a single draw even when the source has no known total. */
function drawShare(
  supply: Supply,
  draw: BatchMeasure,
  portion: boolean,
  lib: Library,
): Rational | "unknown" | undefined {
  const available = supply.demand;
  if (!point(draw.demand)) return undefined;
  // An explicit edge can measure an as-needed pool. A use cannot turn an
  // unquantified ingredient into a measured output just by returning it.
  if (!available) return !portion || supply.origin === "operation" ? "unknown" : undefined;
  if (!point(available)) return undefined;
  if (cmp(available.terms[0].lo, ZERO) === 0) return undefined;
  const ratio = quantityRatio(draw.demand, available);
  if (ratio) return ratio;

  // A prepared Product's facts cannot convert its raw ingredient. An open
  // input or returned portion still has to fit the original allocation.
  if (supply.measured && draw.measured && supply.measured !== draw.measured)
    return supply.localPreparation ? "unknown" : undefined;
  if (supply.product && supply.product !== draw.product) return undefined;
  const requested = inUnits(draw, lib, available);
  return requested && quantityRatio(requested, available);
}

function measuredDraw(supply: Supply, demand: Quantity): Supply {
  return supply.origin === "byproduct" ? { demand } : { ...supply, demand };
}

/** Check all active consumers before accepting any assignment, including siblings without a binding. */
function checkedInputs(exp: Expansion, lib: Library): ReadonlyMap<XEdge, Allocation> {
  const sources = new Map(exp.nodes.map((n) => [n.path, n]));
  const supplied = new Map<string, Allocation>();
  const draws = new Map<XEdge, Allocation>();
  const splits = new Map<string, Map<XEdge | string, Rational | "unknown">>();
  const blocked = new Set<string>();

  function block(from: Allocation) {
    blocked.add(from.ref);
    for (const port of from.possiblePorts ?? []) blocked.add(`${from.ref}.${port}`);
  }

  // Count a forwarded allocation once at its source, then check its consumers against
  // their own portion. Independent output ports and separate makes have distinct refs.
  function take(from: Allocation, by: string | XEdge, measure: Supply, portion = false) {
    if (point(measure.demand) && cmp(measure.demand.terms[0].lo, ZERO) === 0) return;
    const share = drawShare(from.measure, measure, portion, lib);
    if (from.possiblePorts || share === undefined) {
      block(from);
      return;
    }
    let split = splits.get(from.ref);
    if (!split) {
      split = new Map();
      splits.set(from.ref, split);
    }
    split.set(by, share);
  }

  // Expansion orders sources before their consumers, including open inputs and shared portions.
  for (const step of exp.nodes) {
    edges: for (const [index, edge] of step.inputs.entries()) {
      const source = sources.get(nodeOfRef(edge.from));
      if (!source || source.perBatch || source.unresolved || source.boundRemainder || source.node.kind === "discard")
        continue;
      let from: Allocation;
      if (source.boundFrom || source.batch) {
        const parent = supplied.get(source.path);
        if (!parent || source.inputs.length !== 1) continue;
        from = parent;
      } else {
        const allocation = sourceAllocation(source, edge.from);
        if (!allocation) continue;
        from = allocation;
      }

      for (const draw of step.inputDraws?.get(index) ?? []) {
        if (draw === "unknown") {
          block(from);
          continue edges;
        }
        if (draw === "byproduct") {
          const { demand } = from.measure;
          from = { ...from, measure: { origin: "byproduct", ...(demand ? { demand } : {}) } };
          continue;
        }
        const { at, amount } = draw;
        const portion = "demand" in amount;
        const measure = portion ? amount : measuredDraw(from.measure, amount);
        take(from, at, measure, portion);
        from = { ref: at, measure, parent: from };
      }

      // A shared member's edge repeats its selected portion, already counted above.
      if (step.batch) {
        supplied.set(step.path, from);
        continue;
      }
      if (edge.uncertainQty || edge.asNeeded || edge.qty === "remainder") {
        if (step.node.kind !== "discard" || edge.qty !== "remainder") block(from);
        continue;
      }
      const measure = edge.qty ? measuredDraw(from.measure, edge.qty) : from.measure;
      if (step.boundFrom) {
        if (edge.qty) {
          take(from, step.path, measure);
          from = { ref: step.path, measure, parent: from };
        }
        const before = step.node.kind === "input" && step.node.measured === "before";
        from = { ...from, measure: { ...measure, localPreparation: false, ...(before ? { measured: "before" } : {}) } };
        supplied.set(step.path, from);
      } else {
        take(from, edge, measure);
        if (measure.origin !== "byproduct") draws.set(edge, { ...from, measure });
      }
    }
  }

  for (const [ref, split] of splits) {
    let total = ZERO;
    for (const share of split.values()) {
      if (share !== "unknown") total = add(total, share);
      else if (split.size > 1) blocked.add(ref);
    }
    if (cmp(total, ONE) > 0) blocked.add(ref);
  }
  const checked = new Map<XEdge, Allocation>();
  inputs: for (const [edge, draw] of draws) {
    for (let source: Allocation | undefined = draw; source; source = source.parent)
      if (blocked.has(source.ref)) continue inputs;
    checked.set(edge, draw);
  }
  return checked;
}

/**
 * A single positive draw marked exact in the expansion, when its allocation is known.
 * For timing, first check the root quantity overrides and all quantity defaults and steps.
 * A scale factor alone does not retain their approximation markers.
 * Multiple inputs have no single measure. Never substitute an ingredient's total for a share.
 * @experimental
 */
export function singleStepDemand(exp: Expansion, lib: Library, step: XNode): Quantity | undefined {
  const [edge, next] = step.inputs;
  if (step.node.kind !== "op" || !edge || next) return undefined;
  const demand = checkedInputs(exp, lib).get(edge)?.measure.demand;
  return usableFill(demand) ? demand : undefined;
}

function assignedCounts(
  step: XNode,
  inputs: ReadonlyMap<XEdge, Allocation>,
  lib: Library,
  { kitchen, registry, confirmed }: CookBatchBindings,
  { from, slot, assignments = [] }: CookBatchBinding,
  draws: readonly BatchInput[],
  gaps: BatchGap[],
) {
  // Bind the exact expanded edge, and require the draw to be unique under both port spellings.
  const [edge, duplicate] = step.inputs.filter((e) => e.from === from);
  const draw = edge && !duplicate ? inputs.get(edge) : undefined;
  const measure =
    draw && !step.inputs.some((e) => e !== edge && inputs.get(e)?.ref === draw.ref) ? draw.measure : undefined;
  if (!measure || !point(measure.demand)) {
    gaps.push({
      issue: `need a single scaled input draw for batch demand within the selected supply at ${from}`,
      shopping: "need a single scaled input draw for batch demand",
    });
    return undefined;
  }
  if (cmp(measure.demand.terms[0].lo, ZERO) === 0) return undefined;
  const spec = lib.implementations.get(step.impl)?.equipment?.[slot];
  if (!spec || step.node.kind !== "op" || !step.node.uses?.includes(slot) || draws.some((d) => d.slot !== slot)) {
    gaps.push({
      issue: `cannot verify ${slot} as this operation's batch slot`,
      shopping: "cannot verify the assigned batch slot",
    });
    return undefined;
  }
  if (!confirmed || !kitchen || kitchen.issues.length || registry.issues.length) {
    gaps.push("need this Cook's confirmed equipment snapshot and a valid registry");
    return undefined;
  }
  const types = slotTypes(spec).filter((t) => registry.types.has(t));
  const checked = checkAssignments(assignments, kitchen, registry, types, slot, gaps);
  if (!checked) return undefined;
  const counts = batchCounts(
    {
      ...measure,
      items: checked.items,
      usableCapacity: checked.limit,
    },
    lib,
    draws,
    gaps,
  );
  if (!counts) return undefined;
  if (cmp(counts.batches, rat(assignments.length)) !== 0) {
    gaps.push({
      issue: `need one assignment per batch (expected ${formatRational(counts.batches)}, received ${assignments.length})`,
      shopping: "need one assignment per batch",
    });
    return undefined;
  }
  return { ...counts, rounds: checked.rounds };
}

/** A row may represent several physical items. Only a repeat of both indices requires another round. */
function checkAssignments(
  assignments: NonNullable<CookBatchBinding["assignments"]>,
  kitchen: ResolvedEquipment,
  registry: EquipmentRegistry,
  types: readonly string[],
  slot: string,
  gaps: BatchGap[],
) {
  // Report demand in batch 1's fill units even if the Cook entered the assignments out of order.
  const numbered = assignments.toSorted((a, b) => a.batch - b.batch);
  const limit = numbered[0]?.usableCapacity;
  if (!limit) {
    gaps.push("need an explicit item and a known usable fill limit for each batch");
    return undefined;
  }
  const used = new Map<string, number>();
  let rounds = 0;
  for (let index = 0; index < numbered.length; index++) {
    const assignment = numbered[index];
    if (assignment?.batch !== index + 1) {
      gaps.push("need exactly one assignment per batch, numbered from 1");
      return undefined;
    }
    const { batch, row, unit, usableCapacity } = assignment;
    const item = Number.isSafeInteger(row) && row >= 0 ? kitchen.items[row] : undefined;
    if (!item || !Number.isSafeInteger(item.count) || !Number.isSafeInteger(unit) || unit < 0 || unit >= item.count) {
      gaps.push({
        issue: `batch ${batch} needs an item in this Cook's inventory`,
        shopping: "each batch needs an item in this Cook's inventory",
      });
      return undefined;
    }
    const type = registry.types.get(item.type);
    if (!type || type.consumable || !types.some((need) => canServe(registry, item.type, need))) {
      gaps.push({
        issue: `the item assigned to batch ${batch} cannot serve slot ${slot}`,
        shopping: "an assigned item cannot serve the batch slot",
      });
      return undefined;
    }
    if (!usableFill(usableCapacity) || compareQuantities(usableCapacity, limit) !== 0) {
      gaps.push("need the same known positive usable fill limit for every assigned batch");
      return undefined;
    }
    const id = `${row}/${unit}`;
    const times = (used.get(id) ?? 0) + 1;
    used.set(id, times);
    rounds = Math.max(rounds, times);
  }
  return { items: [...used.keys()], limit, rounds: rat(rounds) };
}

interface OperationBatches {
  counts: ReturnType<typeof batchCounts>;
  perBatch: CapacityRequirement["perBatch"];
  slot?: string;
}

function planBatches(
  exp: Expansion,
  resolve: (step: XNode, draws: readonly BatchInput[], gaps: BatchGap[]) => OperationBatches | undefined,
): {
  plans: readonly CapacityPlan[];
  issues: readonly string[];
  /** Requirements whose total is unknown. Keep the written rate and omit private assignment details from gaps. */
  unresolved?: readonly (BatchInput & { gaps: readonly string[] })[];
} {
  const plans: CapacityPlan[] = [];
  const issues: string[] = [];
  const unresolved: (BatchInput & { gaps: readonly string[] })[] = [];
  const declared = new Map<string, BatchInput>();
  const uncertainRates = new Set<string>();
  for (const { path, node, perBatch } of exp.nodes) {
    if (!perBatch || node.kind !== "input") continue;
    if (perBatch.uncertainQty) uncertainRates.add(path);
    const qty = perBatch.uncertainQty ? (perBatch.exact ?? perBatch.qty) : perBatch.qty;
    declared.set(path, { input: path, product: node.product, slot: perBatch.slot, qty });
  }
  for (const step of exp.nodes) {
    const { path, node, inputs } = step;
    if (node.kind !== "op") continue;
    const draws = inputs.flatMap(({ from }) => declared.get(from) ?? []);
    const reasons: BatchGap[] = [];
    const req = resolve(step, draws, reasons);
    const counts = req?.counts;
    if (!counts) {
      if (reasons.length === 0) continue;
      // Only Cook bindings carry an assigned slot. Keep the original diagnostics for unbound capacity checks.
      const gaps = [];
      for (const reason of reasons) {
        const detail = typeof reason === "string" ? reason : reason.issue;
        issues.push(`${path}: ${detail}`);
        gaps.push(typeof reason !== "string" && req?.slot !== undefined ? reason.shopping : detail);
      }
      for (const draw of draws) unresolved.push({ ...draw, gaps });
      if (req?.slot !== undefined) {
        for (const extra of req.perBatch) unresolved.push({ ...extra, input: path, slot: req.slot, gaps });
      }
      continue;
    }
    const total = (qty: Quantity) => scaleQuantity(qty, counts.batches);
    // A known number of batches can still leave one consumable's rate unresolved.
    const known = draws.filter((draw) => {
      if (!uncertainRates.has(draw.input)) return true;
      const message = `${draw.input} needs a single positive rounding increment`;
      issues.push(`${path}: ${message}`);
      unresolved.push({ ...draw, gaps: [message] });
      return false;
    });
    plans.push({
      path,
      ...counts,
      consumables: [
        ...known.map(({ input, product, qty }) => ({ input, product, qty: total(qty) })),
        ...req.perBatch.map(({ product, qty }) => ({ product, qty: total(qty) })),
      ],
    });
  }
  return { plans, issues, ...(unresolved.length ? { unresolved } : {}) };
}
