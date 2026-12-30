import { type Expansion, type Library, planCookBatches } from "../core/index.ts";
import { heldIn, vesselWaitIssue } from "./availability.ts";
import { type ItemBindings, type ItemUse, checkItemUses } from "./item-states.ts";
import {
  type Op,
  type Placed,
  type ScheduleOptions,
  type StatefulLanes,
  type Task,
  type Want,
  cmpStr,
  must,
} from "./model.ts";

/** A batch slot takes a fixed set of items from each assigned equipment type.
 * @experimental
 */
export interface BatchWant extends Want {
  readonly lanes: readonly [string];
  readonly batchItems: readonly string[];
}

interface Item {
  readonly id: string;
  readonly type: string;
  readonly units: number;
}

function assignedSlot(slot: string, items: readonly Item[]): BatchWant[] {
  const lanes = new Map<string, Map<string, number>>();
  for (const { type, id, units } of items) {
    const lane = lanes.get(type) ?? new Map<string, number>();
    lane.set(id, units);
    lanes.set(type, lane);
  }
  return [...lanes].map(([type, lane]) => ({
    slot,
    lanes: [type],
    units: [...lane.values()].reduce((sum, units) => sum + units, 0),
    batchItems: [...lane.keys()],
  }));
}

type Equipment = NonNullable<ScheduleOptions["equipment"]>;

/** Pick whole physical items for a slot that may need a wash, including
 * substitutes. Deduct their places from this operation's available room.
 * @experimental
 */
export function cleaningItems(
  want: Want,
  scope: string,
  equipment: Equipment,
  named: ReadonlySet<string>,
  taken: ReadonlyMap<string, number>,
  room: Map<string, number>,
  previous: ReadonlyMap<string, { scope: string; slot: string; step: number }>,
) {
  // A rate can expand to an arbitrary number of places. Keep implicit
  // reservations and the washes they could add bounded.
  if (want.units > 1024 || !Number.isSafeInteger(want.units) || want.units < 1) return;
  const known = new Set([...named, ...previous.keys()]);
  const choices: Item[] = [];
  for (const [row, item] of equipment.kitchen.items.entries()) {
    if (item.holds === "unlimited" || !want.lanes.includes(item.type)) continue;
    // All previously unused, unnamed items in this row are interchangeable.
    let fresh = 0;
    for (let unit = 0; unit < item.count && fresh < want.units; unit++) {
      const id = `${row}/${unit}`;
      if (taken.has(id) || known.has(id)) continue;
      choices.push({ id, type: item.type, units: item.holds });
      fresh++;
    }
  }
  for (const id of known) {
    if (taken.has(id)) continue;
    const row = equipment.kitchen.items[Number(id.split("/")[0])];
    if (row && row.holds !== "unlimited" && want.lanes.includes(row.type))
      choices.push({ id, type: row.type, units: row.holds });
  }
  if (choices.length < want.units) return;
  // Continue the same slot, then use fresh spares before any item
  // assigned elsewhere in the Cook. Otherwise reuse the oldest item.
  const priority = (id: string) => {
    const last = previous.get(id);
    if (!last) return named.has(id) ? -1 : -2;
    return last.scope === scope && last.slot === want.slot ? -3 - last.step : last.step;
  };
  choices.sort(
    (a, b) =>
      priority(a.id) - priority(b.id) || want.lanes.indexOf(a.type) - want.lanes.indexOf(b.type) || cmpStr(a.id, b.id),
  );
  const items: Item[] = [];
  for (const choice of choices) {
    const left = must(room, choice.type) - choice.units;
    if (left < 0) continue;
    room.set(choice.type, left);
    items.push(choice);
    if (items.length === want.units) return { items, needs: assignedSlot(want.slot, items) };
  }
}

// Only a sole item can keep a previous Cook-supplied name. A row/unit
// spelling must always identify that exact item in this snapshot.
function physicalItem(name: string, type: string, { kitchen }: Equipment) {
  const [r, u] = name.split("/").map(Number);
  const rows = kitchen.items;
  if (
    r !== undefined &&
    u !== undefined &&
    name === `${r}/${u}` &&
    rows[r]?.type === type &&
    Number.isInteger(u) &&
    u >= 0 &&
    u < rows[r].count
  )
    return { id: name, holds: rows[r].holds };
  const count = rows.reduce((n, row) => (row.type === type ? n + row.count : n), 0);
  if (count !== 1 || /^\d+\/\d+$/.test(name)) return;
  const index = rows.findIndex((r) => r.type === type);
  const row = rows[index];
  if (row) return { id: `${index}/0`, holds: row.holds };
}

function checkedEquipment({ equipment, batchBindings }: ScheduleOptions) {
  if (
    equipment &&
    batchBindings?.confirmed &&
    equipment.kitchen === batchBindings.kitchen &&
    equipment.registry === batchBindings.registry &&
    !equipment.kitchen.issues.length &&
    !equipment.registry.issues.length
  )
    return equipment;
}

/** Explicit assignments outside batch slots use the same confirmed inventory.
 * @experimental
 */
export function trackedItems(opts: ScheduleOptions, stateful: StatefulLanes, issues: string[]) {
  const byPath = new Map<string, Item[]>();
  const { items } = opts;
  if (!opts.batchBindings || !items?.size) return byPath;
  const equipment = checkedEquipment(opts);
  if (!equipment) {
    if ([...items.values()].some((binding) => binding.uses.size))
      issues.push("tracked items need the same confirmed kitchen snapshot and registry as the schedule");
    return byPath;
  }
  const named = new Set<string>();
  for (const [name, { type, uses }] of [...items].sort(([a], [b]) => cmpStr(a, b))) {
    if (!uses.size) continue;
    const item = physicalItem(name, type, equipment);
    if (!item) {
      issues.push(`${name}: use a snapshot row/unit id for item states on a batch equipment type`);
      continue;
    }
    if (stateful.has(type) || item.holds === "unlimited") {
      issues.push(`${name}: cannot reserve tracked items on heated or unlimited equipment lanes`);
      continue;
    }
    // A row/unit id and a sole item's old name can refer to the same
    // object. Do not let one set of facts silently replace the other.
    if (named.has(item.id)) issues.push(`${item.id}: use one name for this item across all its uses`);
    named.add(item.id);
    for (const path of uses.keys()) {
      const claims = byPath.get(path) ?? [];
      claims.push({ id: item.id, type, units: item.holds });
      byPath.set(path, claims);
    }
  }
  return byPath;
}

/** Assign tracked items only when they identify a single ordinary slot.
 * The Cook's batch assignments already account for those same items.
 * @experimental
 */
export function trackedSlots(
  path: string,
  needs: Want[],
  ordinarySlots: ReadonlySet<Want>,
  items: readonly Item[],
  issues: string[],
  clipped: ReadonlySet<Want>,
): Want[] {
  const selected = new Map<Want, Item[]>();
  for (const item of items) {
    if (needs.some((w) => w.batchItems?.includes(item.id))) continue;
    const compatible = needs.filter((w) => !w.batchItems && w.lanes.includes(item.type));
    const [want, other] = compatible.filter((w) => ordinarySlots.has(w));
    if (!want) {
      const [batch] = compatible;
      if (batch) issues.push(`${path}: ${item.id} needs a checked batch assignment for ${batch.slot}`);
      else if (!needs.some((w) => w.batchItems))
        issues.push(`${path}: ${item.id} differs from the scheduled equipment`);
      continue;
    }
    if (other) {
      issues.push(`${path}: ${item.id} could fill several slots, need an unambiguous assignment`);
      continue;
    }
    const claims = selected.get(want) ?? [];
    if (!claims.some((c) => c.id === item.id)) claims.push(item);
    selected.set(want, claims);
  }
  if (!selected.size) return needs;
  return needs.flatMap((w) => {
    const claims = selected.get(w);
    if (!claims || clipped.has(w)) return [w];
    if (claims.length !== w.units) {
      issues.push(`${path}: need a tracked item for each of the ${w.units} places in ${w.slot}`);
      return [w];
    }
    return assignedSlot(w.slot, claims);
  });
}

/** Reserve the checked inventory for the aggregate step. A batch count gives no timing information.
 * @experimental
 */
export function batchSlots(
  exp: Expansion,
  lib: Library,
  opts: ScheduleOptions,
  stateful: StatefulLanes,
  split: ReadonlyMap<string, number>,
  issues: string[],
) {
  const slots = new Map<string, BatchWant[]>();
  const { batchBindings, equipment } = opts;
  if (!batchBindings) return slots;
  const plan = planCookBatches(exp, lib, batchBindings);
  issues.push(...plan.issues);
  for (const { path } of plan.plans) {
    if (!equipment || equipment.kitchen !== batchBindings.kitchen || equipment.registry !== batchBindings.registry) {
      issues.push(`${path}: batch assignments need the same kitchen snapshot and registry as the schedule`);
      continue;
    }
    if (split.has(path)) {
      issues.push(`${path}: cannot reserve an aggregate batch assignment across separate recipe rounds`);
      continue;
    }
    const { slot, assignments = [] } = must(batchBindings.operations, path);
    const items: Item[] = [];
    // planCookBatches has checked every assignment. Count a reused item only once,
    // reserving all its places even if the kitchen allows other work to share this type.
    for (const { row, unit } of assignments.toSorted((a, b) => a.row - b.row || a.unit - b.unit)) {
      const item = equipment.kitchen.items[row];
      if (!item || stateful.has(item.type) || item.holds === "unlimited") {
        issues.push(`${path}: cannot reserve batch items on heated or unlimited equipment lanes`);
        items.length = 0;
        break;
      }
      items.push({ id: `${row}/${unit}`, type: item.type, units: item.holds });
    }
    if (items.length) slots.set(path, assignedSlot(slot, items));
  }
  return slots;
}

/** Combine the batch assignments with explicit effects and holds on the very same items. */
function batchItemUses(
  ops: ReadonlyMap<string, Op>,
  opts: ScheduleOptions,
  at: ReadonlyMap<string, Placed>,
  tasks: readonly Task[],
  issues: string[],
): ItemBindings | undefined {
  const { items } = opts;
  const equipment = checkedEquipment(opts);
  if (!equipment) return items;
  const uses = new Map<string, { type: string; uses: Map<string, ItemUse> }>();
  for (const [node, op] of ops) {
    for (const { batchItems, lanes } of op.needs) {
      const [type] = lanes;
      if (!batchItems || !type) continue;
      for (const id of batchItems) {
        const binding = uses.get(id) ?? { type, uses: new Map<string, ItemUse>() };
        binding.uses.set(node, {});
        uses.set(id, binding);
      }
    }
  }
  if (!items?.size) return uses;
  const merged = new Map(items);
  const namedUses = new Map<string, Map<string, ItemUse>>();
  const resources = new Map(tasks.map((t) => [t.node, t.resources]));
  for (const [name, binding] of [...items].sort(([a], [b]) => cmpStr(a, b))) {
    if (!binding.uses.size) continue;
    const id = physicalItem(name, binding.type, equipment)?.id;
    const declared = new Map(binding.uses);
    const batch = id && uses.get(id);
    // Only the exact mapped item can carry an effect or receive a handoff.
    // Keep missing tasks for the item-state checker. A saved resource list
    // cannot change the mapping or carry facts on another item.
    for (const path of [...declared.keys()].sort(cmpStr)) {
      const op = ops.get(path);
      if (!op || !at.has(path) || op.action?.kind === "storage") continue;
      const fixed = op.needs.some((w) => w.batchItems);
      if (!fixed && op.action?.kind === "clean") continue;
      if (!batch || !batch.uses.has(path)) {
        // An ordinary spare can be fixed even when the batch has no
        // assignment. Its presence cannot turn a gap into a checked batch.
        if (op.action?.kind === "clean" || op.hasBatch)
          issues.push(`${path}: ${name} differs from the assigned batch items`);
        declared.delete(path);
      } else if (!resources.get(path)?.includes(binding.type)) {
        issues.push(`${path}: ${name} differs from the scheduled equipment`);
        declared.delete(path);
        batch.uses.delete(path);
      }
    }
    if (id) namedUses.set(id, declared);
    merged.set(name, { type: binding.type, uses: batch ? new Map([...batch.uses, ...declared]) : declared });
    if (id) uses.delete(id);
  }
  // Inferred transitions can also carry an explicit use without their
  // own recipe slot. The slot reservations already check ordinary steps.
  for (const hold of heldIn(ops, at)) {
    if (
      hold.need.batchItems?.some((id) =>
        [...(namedUses.get(id)?.keys() ?? [])].some((path) => {
          const task = at.get(path);
          return (
            task &&
            task.start < hold.end &&
            task.end > hold.start &&
            // An instantaneous effect strictly inside the hold uses the item too.
            !task.needs.some((n) => n.batchItems?.includes(id))
          );
        }),
      )
    )
      issues.push(vesselWaitIssue(hold));
  }
  for (const [id, binding] of uses) {
    const existing = merged.get(id);
    if (existing?.uses.size) issues.push(`${id}: batch item conflicts with a different named item`);
    else merged.set(id, binding);
  }
  return merged;
}

/** Rebuild the physical uses from recipe operations after resolving any collisions with saved event ids.
 * @experimental
 */
export function scheduledItemIssues(
  ops: ReadonlyMap<string, Op>,
  tasks: readonly Task[],
  opts: ScheduleOptions,
  placement: readonly Placed[],
): string[] {
  const issues: string[] = [];
  const items = batchItemUses(ops, opts, new Map(placement.map((p) => [p.path, p])), tasks, issues);
  return [...issues, ...checkItemUses(tasks, items, opts.equipment, placement, opts.items)];
}
