import type { TaskAction } from "../core/index.ts";
import { cmpStr, type Placed, type ScheduleOptions, type Task } from "./model.ts";

/** A fact established at the end of an operation on a physical item.
 * @experimental
 */
export interface ItemFact {
  readonly value: string;
  /** Maximum age in whole seconds. Omit for a fact that lasts until changed. */
  readonly maxAge?: number;
}

/** A Cook's use of an exclusive physical item at one expanded task.
 * @experimental
 */
export interface ItemUse {
  /** Facts needed at the start of this task. */
  readonly requires?: Readonly<Record<string, string>>;
  /** A null effect removes just that fact. Releasing an item has no implicit effects. */
  readonly effects?: Readonly<Record<string, ItemFact | null>>;
  /** Keep this item occupied until this named next use takes over. Chain holds for multiple draws. */
  readonly holdUntil?: string;
}

/** Physical item id → equipment type and uses by expanded task path. Supply all uses of each tracked item.
 * @experimental
 */
export type ItemBindings = ReadonlyMap<
  string,
  {
    readonly type: string;
    readonly uses: ReadonlyMap<string, ItemUse>;
  }
>;

/**
 * Check explicit item assignments after placement. Only a sole item also takes every use
 * of its lane. Facts and lifetimes come solely from explicit effects.
 * @experimental
 */
export function itemStateIssues(
  tasks: readonly (Pick<Task, "node" | "start" | "end"> & TaskAction & Partial<Pick<Task, "resources">>)[],
  bindings?: ItemBindings,
  equipment?: ScheduleOptions["equipment"],
  placement?: readonly Placed[],
): string[] {
  return checkItemUses(tasks, bindings, equipment, placement, bindings);
}

/** Check all tracked uses. Only an exclusive binding supplied by the Cook
 * extends to every other use of the sole item in a lane.
 * @experimental
 */
export function checkItemUses(
  tasks: Parameters<typeof itemStateIssues>[0],
  bindings: ItemBindings | undefined,
  equipment: ScheduleOptions["equipment"],
  placement: readonly Placed[] | undefined,
  exclusive: ItemBindings | undefined,
): string[] {
  if (!bindings?.size) return [];
  const issues: string[] = [];
  const byNode = new Map(tasks.map((t) => [t.node, t]));
  const duplicates = new Set<string>();
  if (byNode.size !== tasks.length) {
    const seen = new Set<string>();
    for (const task of tasks) {
      if (seen.has(task.node)) duplicates.add(task.node);
      seen.add(task.node);
    }
  }
  const lanes = new Map(placement?.map((p) => [p.path, [...p.needs, ...p.heat].map((n) => n.lane)]));
  const claimed = new Map<string, number>();
  for (const [item, { type, uses }] of [...bindings].sort(([a], [b]) => cmpStr(a, b))) {
    const facts = new Map<string, { fact: ItemFact; end: number }>();
    let busyUntil = -Infinity;
    let owner: string | undefined;
    let handoff: string | undefined;
    // If there is just one item of this type, even an inferred wash must use it.
    const assigned = new Map(uses);
    const count = equipment?.kitchen.items.reduce((n, i) => n + (i.type === type ? i.count : 0), 0);
    if (count !== undefined && uses.size) {
      const needed = (claimed.get(type) ?? 0) + 1;
      claimed.set(type, needed);
      if (needed > count) issues.push(`${item}: only ${count} of type ${type} available`);
    }
    if (count === 1 && uses.size && exclusive?.get(item)?.uses.size) {
      for (const task of tasks) {
        if (assigned.has(task.node)) continue;
        // A stale timeline can omit the lane or retain an old wash no longer inferred.
        if (
          task.resources?.includes(type) ||
          lanes.get(task.node)?.includes(type) ||
          (task.kind === "clean" && task.target === type)
        )
          assigned.set(task.node, {});
      }
    }
    const ordered = [...assigned]
      .sort(([a], [b]) => cmpStr(a, b))
      .flatMap(([node, use]) => {
        const task = byNode.get(node);
        if (!task) {
          issues.push(`${node}: missing task for ${item}`);
          return [];
        }
        if (
          duplicates.has(node) ||
          !Number.isSafeInteger(task.start) ||
          !Number.isSafeInteger(task.end) ||
          task.end < task.start
        ) {
          issues.push(`${node}: invalid task interval for ${item}`);
          return [];
        }
        return [{ ...task, use }];
      })
      .sort((a, b) => a.start - b.start || a.end - b.end || cmpStr(a.node, b.node));
    const valid = new Map(ordered.map((t) => [t.node, t]));
    let instant: number | undefined;
    for (const { node, start, end, use } of ordered) {
      if (start === end) {
        if (instant === start) issues.push(`${node}: ambiguous simultaneous use of ${item}`);
        instant = start;
      }
      if (start < busyUntil || (start === busyUntil && handoff !== undefined && node !== handoff))
        issues.push(`${node}: ${item} is occupied by ${owner}`);
      for (const [key, value] of Object.entries(use.requires ?? {}).sort(([a], [b]) => cmpStr(a, b))) {
        const known = facts.get(key);
        if (!known || known.end > start || known.fact.value !== value)
          issues.push(`${node}: ${item} needs ${key}=${value}`);
        else if (known.fact.maxAge !== undefined && start - known.end > known.fact.maxAge)
          issues.push(`${node}: ${item} ${key}=${value} expired`);
      }
      for (const [key, fact] of Object.entries(use.effects ?? {}).sort(([a], [b]) => cmpStr(a, b))) {
        if (fact === null) facts.delete(key);
        else if (fact.maxAge !== undefined && (!Number.isSafeInteger(fact.maxAge) || fact.maxAge < 0)) {
          facts.delete(key);
          issues.push(`${node}: invalid lifetime for ${item} ${key}`);
        } else facts.set(key, { fact, end });
      }
      let release = end;
      let recipient: string | undefined;
      if (use.holdUntil !== undefined) {
        const next = valid.get(use.holdUntil);
        if (!next || !uses.has(use.holdUntil) || next.node === node || next.start < end)
          issues.push(`${node}: ${item} cannot be held until ${use.holdUntil}`);
        else {
          release = next.start;
          recipient = next.node;
        }
      }
      if (release > busyUntil || (release === busyUntil && node === handoff)) {
        handoff = recipient;
        busyUntil = release;
        owner = node;
      }
    }
  }
  return issues;
}
