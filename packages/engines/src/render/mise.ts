import {
  type Quantity,
  type Rational,
  ZERO,
  add,
  cmp,
  parseQuantity,
  quantityRatio,
  rat,
} from "@honestonions/recipe-schema";
import {
  type Expansion,
  type Library,
  type TaskAction,
  type XEdge,
  type XNode,
  compareCodeUnits,
  displayAmount,
  nodeOfRef,
  productName,
} from "../core/index.ts";

/**
 * The scheduling information needed to plan prep bowls.
 * @experimental
 */
export interface MiseTimeline {
  readonly tasks: readonly {
    readonly node: string;
    readonly start: number;
    readonly end: number;
    readonly kind: TaskAction["kind"];
    readonly additions?: readonly {
      readonly from: string;
      readonly at: number;
    }[];
  }[];
  readonly issues: readonly string[];
}

/**
 * An advisory bowl size, with unknown for loads that cannot be compared.
 * @experimental
 */
export type BowlSize = "small" | "medium" | "large" | "unknown";

/**
 * One expanded draw or pantry component in a prep bowl.
 * @experimental
 */
export interface MiseInput {
  readonly from: string;
  readonly label: string;
  readonly qty: XEdge["qty"];
  readonly tare: boolean;
}

/**
 * Inputs entering one operation together, with a reusable bowl number.
 * @experimental
 */
export interface MiseBowl {
  readonly node: string;
  readonly step: string;
  readonly at: number;
  readonly free: number;
  readonly size: BowlSize;
  readonly vessel: number;
  readonly inputs: readonly MiseInput[];
}

/**
 * Prep bowls in order of use and the number required in each size.
 * @experimental
 */
export interface MisePlan {
  readonly bowls: readonly MiseBowl[];
  readonly containers: Readonly<Record<BowlSize, number>>;
  readonly issues: readonly string[];
}

interface MiseHelpers {
  readonly stepText: (node: XNode, exp: Expansion, lib: Library) => string;
  readonly sourceQuantity: (src: XNode) => Quantity | undefined;
  readonly displayEdgeAmount: (lib: Library, edge: XEdge, src: XNode | undefined) => string | null;
  readonly isWholeDraw: (src: XNode, qty: XEdge["qty"]) => boolean;
}

type MiseTask = MiseTimeline["tasks"][number];
type PendingBowl = Omit<MiseBowl, "vessel">;

const sizes: readonly BowlSize[] = ["small", "medium", "large", "unknown"];

const gram = parseQuantity("1 g");
const cup = parseQuantity("1 [cup_us]");

// Advisory load bands. Mass and volume stay independent.
// These are prep recommendations, not physical capacity conversions.
const massLimits = { small: rat(100, 1), medium: rat(500, 1) };
const volumeLimits = { small: rat(1, 2), medium: rat(2, 1) };

function grams(qty: XEdge["qty"]): boolean {
  return (
    qty !== undefined && qty !== "remainder" && qty.terms.length > 0 && qty.terms.every((term) => term.unit === "g")
  );
}

/** Sum the upper ends of comparable amounts without changing dimensions. */
function totalIn(inputs: readonly MiseInput[], unit: Quantity): Rational | undefined {
  let total = ZERO;
  for (const input of inputs) {
    const q = input.qty;
    if (!q || q === "remainder" || q.terms.some((term) => term.bound)) return undefined;

    const upper: Quantity = {
      terms: q.terms.map((term) => {
        const lo = term.hi ?? term.lo;
        return {
          lo,
          approx: term.approx,
          ...(term.unit !== undefined ? { unit: term.unit } : {}),
        };
      }),
    };
    const amount = quantityRatio(upper, unit);
    if (amount === undefined) return undefined;
    total = add(total, amount);
  }
  return total;
}

function band(total: Rational, limits: { readonly small: Rational; readonly medium: Rational }): BowlSize {
  if (cmp(total, limits.small) <= 0) return "small";
  if (cmp(total, limits.medium) <= 0) return "medium";
  return "large";
}

function bowlSize(inputs: readonly MiseInput[]): BowlSize {
  const mass = totalIn(inputs, gram);
  if (mass !== undefined) return band(mass, massLimits);

  const volume = totalIn(inputs, cup);
  if (volume !== undefined) return band(volume, volumeLimits);

  return "unknown";
}

/** Preserve a partial draw's amount and never assign a shared total to each draw. */
function inputsOf(edge: XEdge, src: XNode | undefined, lib: Library, helpers: MiseHelpers): MiseInput[] {
  if (src?.blend?.length && !src.sharedPool && !edge.asNeeded && helpers.isWholeDraw(src, edge.qty)) {
    return src.blend.map(({ product, qty }) => ({
      from: edge.from,
      label: `${displayAmount(lib, product, qty)} ${productName(lib, product)}`,
      qty,
      tare: grams(qty),
    }));
  }

  const qty = edge.qty ?? (src && !src.sharedPool ? helpers.sourceQuantity(src) : undefined);

  const amount =
    helpers.displayEdgeAmount(lib, edge, src) ??
    (qty !== undefined ? helpers.displayEdgeAmount(lib, { ...edge, qty }, src) : null);

  const name = src?.product ? productName(lib, src.product) : edge.from;
  const label = [amount, name, edge.asNeeded ? "(as needed)" : undefined]
    .filter((part) => part !== null && part !== undefined)
    .join(" ");

  return [
    {
      from: edge.from,
      label,
      qty,
      tare: grams(qty) && !edge.asNeeded,
    },
  ];
}

/** Match scheduled additions once, preserving distinct draws from one source. */
function groupsOf(
  task: MiseTask,
  op: XNode,
  byPath: ReadonlyMap<string, XNode>,
  lib: Library,
  helpers: MiseHelpers,
  issues: string[],
): Map<number, MiseInput[]> {
  const groups = new Map<number, MiseInput[]>();
  const additions = [...(task.additions ?? [])];
  const interjected = new Set(op.inputs.filter((edge) => edge.interject !== undefined).map((edge) => edge.from));

  for (const edge of op.inputs) {
    let at = task.start;

    // An ordinary draw and an interjection may name the same source.
    // Reserve the scheduled addition for the explicitly marked edge.
    if (edge.interject !== undefined || !interjected.has(edge.from)) {
      const index = additions.findIndex((addition) => addition.from === edge.from);
      const addition = index < 0 ? undefined : additions.splice(index, 1)[0];

      if (addition !== undefined) {
        at = addition.at;
      } else if (edge.interject !== undefined) {
        issues.push(`${task.node}: no scheduled addition for ${edge.from}`);
        continue;
      }
    }

    const src = byPath.get(nodeOfRef(edge.from));
    // Cooked outputs stay in their existing vessels. Only loose ingredients
    // and usable portions need new prep bowls.
    if (
      !src ||
      src.node.kind === "op" ||
      src.node.kind === "discard" ||
      (src.node.kind === "input" && src.node.utility)
    )
      continue;
    const inputs = inputsOf(edge, src, lib, helpers);
    const group = groups.get(at) ?? [];
    group.push(...inputs);
    groups.set(at, group);
  }

  for (const addition of additions) {
    issues.push(`${task.node}: no input for scheduled addition ${addition.from} at ${addition.at}`);
  }

  return groups;
}

/** Gram draws come first, preserving expansion order within each group. */
function weighingOrder(inputs: readonly MiseInput[]): MiseInput[] {
  return [...inputs.filter((input) => input.tare), ...inputs.filter((input) => !input.tare)];
}

/**
 * Allocate the lowest available bowl number within each size.
 *
 * The public timeline omits the scheduler's internal vessel holds.
 * These dedicated prep bowls are conservatively reserved from entry
 * through the consuming task's end. An ending task releases its bowl
 * before another task starting at that second.
 */
function assignBowls(pending: readonly PendingBowl[]): Pick<MisePlan, "bowls" | "containers"> {
  const pool: Record<BowlSize, { free: number; at: number }[]> = {
    small: [],
    medium: [],
    large: [],
    unknown: [],
  };

  const bowls = pending.map((bowl): MiseBowl => {
    const vessels = pool[bowl.size];
    const available = vessels.findIndex((vessel) => vessel.free <= bowl.at && vessel.at < bowl.at);
    const index = available < 0 ? vessels.length : available;
    vessels[index] = { free: bowl.free, at: bowl.at };

    return { ...bowl, vessel: index + 1 };
  });

  const containers = {
    small: pool.small.length,
    medium: pool.medium.length,
    large: pool.large.length,
    unknown: pool.unknown.length,
  };

  return { bowls, containers };
}

/**
 * Build a mise en place plan using the shared expanded-step rendering helpers.
 * @experimental
 */
export function buildMise(exp: Expansion, timeline: MiseTimeline, lib: Library, helpers: MiseHelpers): MisePlan {
  const byPath = new Map(exp.nodes.map((node) => [node.path, node]));
  const issues = [...exp.issues, ...timeline.issues];
  const pending: PendingBowl[] = [];

  for (const task of timeline.tasks) {
    if (task.kind !== "step") continue;
    const op = byPath.get(task.node);
    if (op?.node.kind !== "op") continue;

    const groups = groupsOf(task, op, byPath, lib, helpers, issues);
    if (!groups.size) continue;

    const step = helpers.stepText(op, exp, lib);
    for (const [at, inputs] of groups) {
      if (!inputs.length) continue;
      pending.push({
        node: task.node,
        step,
        at,
        free: Math.max(at, task.end),
        size: bowlSize(inputs),
        inputs: weighingOrder(inputs),
      });
    }
  }

  pending.sort((a, b) => a.at - b.at || compareCodeUnits(a.node, b.node) || a.free - b.free);

  return {
    ...assignBowls(pending),
    issues: [...new Set(issues)],
  };
}

/**
 * Render the prep order, tare instructions and reusable container counts.
 * @experimental
 */
export function renderMise(plan: MisePlan, time: (seconds: number) => string = (seconds) => `${seconds} s`): string {
  const lines = ["mise en place", ""];
  const counts = sizes.filter((size) => plan.containers[size] > 0).map((size) => `${plan.containers[size]} ${size}`);

  lines.push(`prep bowls: ${counts.join(", ") || "none"}`);

  if (plan.containers.unknown > 0) {
    lines.push("  Check the capacity of bowls marked unknown.");
  }

  for (const bowl of plan.bowls) {
    lines.push("", `${time(bowl.at)}  ${bowl.size} bowl ${bowl.vessel}  → ${bowl.node}`, `  ${bowl.step}`);

    for (const input of bowl.inputs) {
      lines.push(`  - ${input.tare ? "tare → weigh " : ""}${input.label}`);
    }

    lines.push(`  bowl free at ${time(bowl.free)}`);
  }

  if (plan.issues.length) {
    lines.push("", "issues:", ...plan.issues.map((issue) => `  ! ${issue}`));
  }

  return lines.join("\n");
}
