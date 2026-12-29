import { additionsOf } from "./interjections.ts";
import { type Window, GRID, WINDOW, WINDOW_ALLOWANCE, type Need, type Op, type Placed, must } from "./model.ts";

interface Span {
  readonly start: number;
  readonly end: number;
  readonly load: number;
}

/** Relaxed: every 20-minute window the new tasks touch stays at or under 70% of the cook.
 * @experimental
 */
export function headroom(placed: readonly Placed[], added: readonly Span[]): boolean {
  const loaded = added.filter((a) => a.load > 0 && a.end > a.start);
  if (!loaded.length) return true;
  const all: Span[] = [...placed.filter((p) => p.load > 0), ...loaded];
  const from = Math.floor((Math.min(...loaded.map((a) => a.start)) - WINDOW) / GRID) * GRID;
  const to = Math.max(...loaded.map((a) => a.end));
  for (let w = from; w < to; w += GRID) if (loadIn(all, w, w + WINDOW) > WINDOW_ALLOWANCE) return false;
  return true;
}

/** @experimental */
export const loadIn = (tasks: readonly Span[], a: number, b: number) =>
  tasks.reduce((s, t) => s + t.load * Math.max(0, Math.min(b, t.end) - Math.max(a, t.start)), 0);

/** The exact availability diagnostics that can be replaced when this task changes owner.
 * @experimental
 */
export function windowMessages(node: string) {
  return {
    active: `${node}: needs the cook, but runs outside the availability windows`,
    unattended: `${node}: can't be left unattended, but runs while the cook is away`,
    start: `${node}: starts while the cook is away`,
    end: `${node}: ends while the cook is away, and can't stretch to a window`,
  };
}

/**
 * The availability-window problem of one task, if any: at most one, in the order hands-on work, a step that can't be
 * left alone, its start, then its end. A task that takes no time isn't checked.

 * @experimental
 */
export function windowProblem(
  windows: readonly Window[],
  op: { readonly node: string; readonly load: number; readonly safe: boolean },
  at: { readonly start: number; readonly end: number },
): string[] {
  if (!windows.length || at.end <= at.start || inside(windows, at.start, at.end)) return [];
  const messages = windowMessages(op.node);
  if (op.load > 0) return [messages.active];
  if (!op.safe) return [messages.unattended];
  if (!present(windows, at.start)) return [messages.start];
  if (!present(windows, at.end)) return [messages.end];
  return [];
}

/** Moves and washes require hands. An inferred preheat has no op declaring it safe to leave.
 * @experimental
 */
export function inferredWindowProblems(windows: readonly Window[], node: string, at: Span): string[] {
  return windowProblem(windows, { node, load: at.load, safe: false }, at);
}

/** An unattended step still needs its owner present for each hands-on addition.
 * @experimental
 */
export function opWindowProblems(windows: readonly Window[], op: Op, at: Pick<Placed, "start" | "end">): string[] {
  const problems = windowProblem(windows, { node: op.x.path, load: op.load, safe: op.safe }, at);
  if (problems.length || !windows.length || !op.enters.length) return problems;
  return additionsOf(op, at.start, at.end).flatMap((slice) =>
    slice.load > 0 ? windowProblem(windows, { node: slice.path, load: slice.load, safe: false }, slice) : [],
  );
}

/** The windows sorted and merged: ones that overlap or touch count as one.
 * @experimental
 */
export function windowsOf(available: readonly Window[] | undefined): readonly Window[] {
  const out: (readonly [number, number])[] = [];
  for (const [start, end] of [...(available ?? [])].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = out[out.length - 1];
    if (last !== undefined && start <= last[1]) out[out.length - 1] = [last[0], Math.max(last[1], end)];
    else out.push([start, end]);
  }
  return out;
}

/** Whether the cook is present at `t`: in a window, both edges counted. */
const present = (windows: readonly Window[], t: number): boolean =>
  windows.some(([start, end]) => start <= t && t <= end);

/** Whether the whole span lies inside one window.
 * @experimental
 */
export const inside = (windows: readonly Window[], start: number, end: number): boolean =>
  windows.some(([from, to]) => from <= start && end <= to);

/**
 * How long the task takes at `start`: its typical duration when the cook is present throughout, or at its start and
 * end for a step that is safe to leave, else a safe passive step's stretch to the nearest window edge, up to its
 * range's max. Undefined when the windows don't allow the task there.

 * @experimental
 */
export function windowSpan(windows: readonly Window[], op: Op, start: number): number | undefined {
  if (!windows.length || op.dur <= 0) return op.dur;
  const end = start + op.dur;
  if (op.load > 0 || !op.safe) return inside(windows, start, end) ? op.dur : undefined;
  if (present(windows, start) && present(windows, end)) return op.dur;
  if (!present(windows, start)) return undefined;
  const reach = windows
    .flatMap((w) => w)
    .filter((edge) => edge >= end && (op.range.max === undefined || edge - start <= op.range.max));
  return reach.length ? Math.min(...reach) - start : undefined;
}

/**
 * A step safe to leave that can't start at `start` because the cook is away, shortened to the least its range allows
 * so that it still ends where it would have, with the cook present at both ends. Undefined when that doesn't help.

 * @experimental
 */
export function squeeze(windows: readonly Window[], op: Op, start: number): { start: number; dur: number } | undefined {
  if (!windows.length || op.load > 0 || !op.safe || op.range.min <= 0 || op.range.min >= op.dur) return undefined;
  const end = start + op.dur;
  const from = end - op.range.min;
  return present(windows, from) && present(windows, end) ? { start: from, dur: op.range.min } : undefined;
}

/** One step's output waiting in a vessel, from the step's end until the last taker starts. */
interface Held {
  readonly by: string;
  readonly slot: string;
  readonly start: number;
  readonly end: number;
  readonly need: Need;
}

/**
 * The vessels holding food between steps: a consumer that uses the recipe slot its one predecessor in that
 * slot used takes the food from there. Two predecessors in one slot are left alone: they fill one vessel,
 * and which of them holds it between them isn't written. Steps not in `at` yet hold nothing.

 * @experimental
 */
export function heldIn(ops: Map<string, Op>, at: ReadonlyMap<string, Placed>): Held[] {
  const held = new Map<string, Held>();
  for (const consumer of ops.values()) {
    const taker = at.get(consumer.x.path);
    if (!taker) continue;
    for (const { slot, units } of consumer.needs) {
      const from = [...new Set(consumer.preds.map((e) => e.op))].filter((by) =>
        must(ops, by).needs.some((w) => w.slot === slot),
      );
      const [by, ...others] = from;
      const source = by === undefined || others.length ? undefined : at.get(by);
      if (by === undefined || !source) continue;
      const need = source.needs.find((n) => n.vessels?.has(slot));
      if (!need) continue;
      const key = `${by} ${slot}`;
      const end = Math.max(held.get(key)?.end ?? source.end, taker.start);
      const kept = Math.min(units, must(need.vessels!, slot));
      const { lane, capacity } = need;
      held.set(key, { by, slot, start: source.end, end, need: { lane, capacity, units: kept } });
    }
  }
  return [...held.values()].filter((h) => h.end > h.start);
}
