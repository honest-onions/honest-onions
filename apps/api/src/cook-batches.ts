// Batch choices belong to a Cook's saved expansion and equipment. Keep the registry, snapshot and
// kitchen revision private. Only the explicit selections need to accompany the timeline on a save.
import { z } from "@hono/zod-openapi";
import {
  type CookBatchBindings,
  type Expansion,
  type Library,
  canServe,
  nodeOfRef,
  planCookBatches,
  productName,
  slotTypes,
} from "@honestonions/engines/core";
import { displayEdgeAmount, stepText } from "@honestonions/engines/render";
import { formatQuantity, formatRational, isCanonicalQuantity, parseQuantity } from "@honestonions/recipe-schema";
import { storedCookKitchen } from "./kitchen.ts";
import { registry } from "./references.ts";

export const CookBatchAssignment = z
  .strictObject({
    batch: z.int().positive().openapi({ description: "One-based batch number, including any partial last batch." }),
    row: z.int().nonnegative().openapi({ description: "Zero-based row in this Cook's confirmed inventory." }),
    unit: z.int().nonnegative().openapi({ description: "Zero-based physical item within the row." }),
    usableCapacity: z.string().max(256, { abort: true }).refine(isCanonicalQuantity).optional().openapi({
      description: "The known usable fill limit as a canonical quantity. Omit when unknown.",
    }),
  })
  .openapi("CookBatchAssignment");

const selection = z.strictObject({
  path: z.string(),
  slot: z.string(),
  from: z.string(),
  assignments: z
    .array(CookBatchAssignment)
    .refine((rows) => rows.toSorted((a, b) => a.batch - b.batch).every((row, i) => row.batch === i + 1)),
});

export const BatchOperations = z
  .array(selection)
  .refine((ops) => new Set(ops.map((op) => op.path)).size === ops.length);
const saved = z.strictObject({ revision: z.uuid(), operations: BatchOperations });
const privateTimeline = z.object({ batchBindings: saved.optional() });

/** An unedited Cook has no batch revision, even if it has a confirmed kitchen. */
export function savedBatchSelections(timeline: unknown) {
  return privateTimeline.parse(timeline).batchBindings;
}

/** Restore the Cook's exact selections, optionally checking a replacement against the same private snapshot. */
export function storedBatchBindings(timeline: unknown, selections = savedBatchSelections(timeline)): CookBatchBindings {
  const { source, equipment } = storedCookKitchen(timeline);
  return {
    registry,
    confirmed: source === "confirmed",
    ...(equipment ? { kitchen: equipment } : {}),
    operations: new Map(
      (selections?.operations ?? []).map(({ path, slot, from, assignments }) => [
        path,
        {
          slot,
          from,
          assignments: assignments.map(({ usableCapacity, ...item }) => ({
            ...item,
            ...(usableCapacity === undefined ? {} : { usableCapacity: parseQuantity(usableCapacity) }),
          })),
        },
      ]),
    ),
  };
}

function eligibleItems(bindings: CookBatchBindings, spec: Record<string, unknown> | undefined) {
  const { kitchen, confirmed, registry } = bindings;
  if (!spec || !confirmed || !kitchen || kitchen.issues.length || registry.issues.length) return [];
  const needs = slotTypes(spec).filter((id) => registry.types.has(id));
  return kitchen.items.flatMap((item, row) => {
    const type = registry.types.get(item.type);
    if (!type || type.consumable || !needs.some((need) => canServe(registry, item.type, need))) return [];
    return Array.from({ length: item.count }, (_, unit) => ({ row, unit, name: type.name }));
  });
}

/** Show the active per-batch draws only. An incomplete selection survives a save with the planner's gaps. */
export function cookBatches(
  exp: Expansion,
  lib: Library,
  timeline: unknown,
  selections = savedBatchSelections(timeline),
) {
  const bindings = storedBatchBindings(timeline, selections);
  const checked = planCookBatches(exp, lib, bindings);
  const plans = new Map(checked.plans.map((plan) => [plan.path, plan]));
  const selected = new Map(selections?.operations.map((op) => [op.path, op]));
  const nodes = new Map(exp.nodes.map((node) => [node.path, node]));
  const operations = [];

  for (const step of exp.nodes) {
    if (step.node.kind !== "op") continue;
    const slots = new Set(step.inputs.flatMap(({ from }) => nodes.get(from)?.perBatch?.slot ?? []));
    if (!slots.size) continue;
    const sources = [];
    for (const [from, [edge, duplicate]] of Map.groupBy(step.inputs, (e) => e.from)) {
      const src = nodes.get(nodeOfRef(from));
      if (!src || src.perBatch || src.node.kind === "discard") continue;
      const name = src.product
        ? productName(lib, src.product)
        : src.node.kind === "op"
          ? stepText(src, exp, lib)
          : from;
      const amount = edge && !duplicate ? displayEdgeAmount(lib, edge, src) : null;
      sources.push({ from, name, amount });
    }

    const { path } = step;
    const chosen = selected.get(path);
    const plan = plans.get(path);
    // Progressive steps can share a consumable input. The planner prefixes each issue with the step's path.
    const prefix = path + ": ";
    const issues = checked.issues.flatMap((message) =>
      message.startsWith(prefix) ? message.slice(prefix.length) : [],
    );
    for (const slot of slots) {
      // The planner accepts only one batch slot per operation. Show every incompatible declaration.
      const spec = slots.size === 1 ? lib.implementations.get(step.impl)?.equipment?.[slot] : undefined;
      operations.push({
        path,
        text: stepText(step, exp, lib),
        slot,
        sources: slots.size === 1 ? sources : [],
        items: eligibleItems(bindings, spec),
        ...(chosen ? { from: chosen.from } : {}),
        assignments: chosen?.assignments ?? [],
        issues: slots.size === 1 ? issues : ["Cannot use one fill limit for different batch slots."],
        ...(plan
          ? {
              plan: {
                demand: formatQuantity(plan.demand),
                batches: formatRational(plan.batches),
                rounds: formatRational(plan.rounds),
                consumables: plan.consumables.map(({ product, qty }) => ({
                  product,
                  name: productName(lib, product),
                  qty: formatQuantity(qty),
                })),
              },
            }
          : {}),
      });
    }
  }
  return { revision: selections?.revision ?? null, confirmed: bindings.confirmed, operations };
}

/** Refuse fabricated or inactive choices, including an item selected from another Cook's inventory. */
export function offeredSelections(view: ReturnType<typeof cookBatches>, changes: z.infer<typeof BatchOperations>) {
  const offered = new Map(view.operations.map((op) => [op.path, op]));
  return changes.every(({ path, slot, from, assignments }) => {
    const operation = offered.get(path);
    if (!operation || operation.slot !== slot || !operation.sources.some((src) => src.from === from)) return false;
    return assignments.every(({ row, unit }) => operation.items.some((item) => item.row === row && item.unit === unit));
  });
}
