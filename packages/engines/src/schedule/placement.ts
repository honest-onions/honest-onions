import { setting } from "./fmt.ts";
import { type Occupancy } from "./people.ts";
import {
  type Mode,
  type Window,
  RELAXED_STEP,
  RELAXED_REACH,
  type Pools,
  type Need,
  type Edge,
  type HeatNeed,
  type Heat,
  type StatefulLanes,
  type Op,
  type Placed,
  rangeOf,
  sharesSlotScope,
  resourceOf,
  must,
  cmpStr,
  cmpNums,
} from "./model.ts";
import { lagOf, additionsOf } from "./interjections.ts";
import { freshnessMax, overbooked, bindNeeds, heads } from "./operations.ts";
import { headroom, inside, windowSpan, squeeze, heldIn } from "./availability.ts";

interface Group {
  /** Member path → offset of its start from the group's anchor (the group's latest end). */
  readonly offsets: ReadonlyMap<string, number>;
  readonly key: string;
}

/** Placement and validation require a complete set of groups.
 * @experimental
 */
export function buildGroups(ops: Map<string, Op>, forced: Map<string, number>, pools: Pools): Group[] {
  const result = tryBuildGroups(ops, forced, pools);
  if ("unplaced" in result) throw new Error(`schedule: no room for ${result.unplaced}`);
  return result;
}

/**
 * Group operations linked by no-wait edges. Work back from each consumer.
 * Place each operation as late as the cook and the equipment allow.
 * Other operations in the group can cause an unavoidable wait.
 * Record the shortest such wait for each edge in `forced`.
 * If greedy binding fails, the caller must discard the partial waits.
 * @experimental
 */
export function tryBuildGroups(
  ops: Map<string, Op>,
  forced: Map<string, number>,
  pools: Pools,
): Group[] | { unplaced: string } {
  const seen = new Set<string>();
  const groups: Group[] = [];
  for (const path of [...ops.keys()].sort(cmpStr)) {
    if (seen.has(path)) continue;
    const members = new Set([path]);
    const queue = [path];
    while (queue.length) {
      const op = ops.get(queue.shift()!)!;
      for (const e of [...op.succs, ...op.preds])
        if ((e.max === 0 || e.pipelined !== undefined) && !members.has(e.op)) {
          members.add(e.op);
          queue.push(e.op);
        }
    }
    const local = new Map<string, Placed>();
    while (local.size < members.size) {
      const next = [...members]
        .filter((p) => !local.has(p) && ops.get(p)!.succs.every((s) => !members.has(s.op) || local.has(s.op)))
        .sort(cmpStr)[0]!;
      const op = ops.get(next)!;
      const upper =
        Math.min(
          0,
          ...op.succs
            .filter((s) => members.has(s.op))
            .map((s) => must(local, s.op).start + lagOf(s, must(ops, s.op), must(ops, s.op).dur).first),
        ) - op.dur;
      const placed = [...local.values()];
      const at = (c: number): Placed | undefined => {
        const needs = bindNeeds(placed, c, c + op.dur, op.needs, pools);
        const own = needs && {
          path: next,
          start: c,
          end: c + op.dur,
          load: op.load,
          needs,
          heat: [],
          station: op.station,
          tethered: op.tethered,
          raw: op.raw,
        };
        return own && free(placed, c, c + op.dur, own) ? own : undefined;
      };
      const starts = [upper, ...placed.map((x) => x.start - op.dur)].filter((c) => c <= upper).sort((a, b) => b - a);
      let own: Placed | undefined;
      for (const c of starts) if ((own = at(c))) break;
      if (!own) return { unplaced: next };
      local.set(next, own);
    }
    const top = Math.max(...[...local.values()].map((x) => x.end));
    for (const [p, x] of local)
      for (const s of ops.get(p)!.succs)
        if (local.has(s.op))
          forced.set(
            `${p}→${s.op}`,
            must(local, s.op).start + lagOf(s, must(ops, s.op), must(ops, s.op).dur).last - x.end,
          );
    for (const p of members) seen.add(p);
    groups.push({
      offsets: new Map([...local].map(([p, x]) => [p, x.start - top])),
      key: [...members].sort(cmpStr)[0]!,
    });
  }
  return groups;
}

/** @experimental */
export function place(
  ops: Map<string, Op>,
  groups: readonly Group[],
  rule: "perishable" | "critical" | "heat",
  mode: Mode,
  windows: readonly Window[],
  stateful: StatefulLanes,
  pools: Pools,
  keep: boolean,
  move: number,
  wash: number,
): Placed[] {
  const groupOf = new Map<string, Group>();
  for (const g of groups) for (const p of g.offsets.keys()) groupOf.set(p, g);
  const head = heads(ops);
  const groupHead = (g: Group) => Math.max(...[...g.offsets].map(([p, off]) => head.get(p)! + off));
  const perish = (g: Group) =>
    Math.min(
      Infinity,
      ...[...g.offsets.keys()]
        .flatMap((p) => [
          ...ops
            .get(p)!
            .succs.filter((s) => groupOf.get(s.op) !== g)
            .map((s) => freshnessMax(must(ops, p), s) ?? Infinity),
          ops.get(p)!.deadline?.max ?? Infinity,
        ])
        .filter((m) => m > 0),
    );
  // How long the group holds stateful items (an oven, a water bath): the longest goes first, so short runs at
  // other states fit around it and runs at its state can share it.
  const heatHeld = (g: Group) =>
    [...g.offsets.keys()].reduce((s, p) => s + (ops.get(p)!.heat.length ? ops.get(p)!.dur : 0), 0);
  const priority = (g: Group): number[] =>
    rule === "perishable"
      ? [perish(g), -groupHead(g)]
      : rule === "heat"
        ? [-heatHeld(g), perish(g), -groupHead(g)]
        : [-groupHead(g)];

  const placed = new Map<string, Placed>();
  const done = new Set<Group>();
  while (done.size < groups.length) {
    const ready = groups.filter(
      (g) =>
        !done.has(g) &&
        [...g.offsets.keys()].every((p) => ops.get(p)!.succs.every((s) => groupOf.get(s.op) === g || placed.has(s.op))),
    );
    if (!ready.length) throw new Error("schedule: cycle among groups");
    // A group whose control partners are placed can be pinned to them, so it goes first; otherwise the rule decides.
    const partnersPlaced = (g: Group) =>
      [...g.offsets.keys()].every((p) => {
        const op = ops.get(p);
        return op !== undefined && op.control.every((c) => placed.has(c.op));
      });
    // Keeping vessels free: a step whose output a placed step takes from its vessel goes next, so nothing lands between.
    const holdsFor = (g: Group) =>
      keep &&
      [...g.offsets.keys()].some((p) =>
        must(ops, p).succs.some(
          (s) =>
            placed.has(s.op) &&
            must(ops, s.op).needs.some((w) => must(ops, p).needs.some((mine) => mine.slot === w.slot)) &&
            sharesSlotScope(must(ops, p), must(ops, s.op)),
        ),
      );
    ready.sort(
      (a, b) =>
        Number(!partnersPlaced(a)) - Number(!partnersPlaced(b)) ||
        Number(!holdsFor(a)) - Number(!holdsFor(b)) ||
        cmpNums(priority(a), priority(b)) ||
        cmpStr(a.key, b.key),
    );
    const g = ready[0]!;
    const members = [...g.offsets].map(([p, off]) => ({ op: ops.get(p)!, off }));
    let upper = Infinity;
    let lower = -Infinity;
    for (const { op, off } of members) {
      if (!op.succs.length || op.deadline) upper = Math.min(upper, (op.deadline?.at ?? 0) - off - op.dur);
      if (op.deadline?.max !== undefined) lower = Math.max(lower, op.deadline.at - op.deadline.max - off - op.dur);
      for (const s of op.succs) {
        if (groupOf.get(s.op) === g) continue;
        const c = must(placed, s.op);
        const lag = lagOf(s, must(ops, s.op), c.end - c.start);
        upper = Math.min(upper, c.start + lag.first - off - op.dur);
        if (s.max !== undefined) lower = Math.max(lower, c.start + lag.last - s.max - off - op.dur);
      }
    }
    const all = [...placed.values()];
    /** Place the group at `anchor`. Use the longest durations its windows allow.
     * Bind each stateful need to the first available item. Return `undefined` if any step cannot fit. */
    const tryAt = (anchor: number, reserve = keep, enforceGap = true): Placed[] | undefined => {
      const out: Placed[] = [];
      for (const { op, off } of members) {
        const asked = anchor + off;
        // For a group of one step that can run unattended, try a shorter duration within range to meet the target.
        const squeezed =
          members.length === 1 && windowSpan(windows, op, asked) === undefined
            ? squeeze(windows, op, asked)
            : undefined;
        const start = squeezed?.start ?? asked;
        const dur = squeezed?.dur ?? windowSpan(windows, op, start);
        if (dur === undefined) return undefined;
        const end = start + dur;
        // A step stretched to reach a window still has to finish before what draws on it.
        const drawsAt = (s: Edge) => {
          const c = placed.get(s.op);
          return c ? c.start + lagOf(s, must(ops, s.op), c.end - c.start).first : Infinity;
        };
        if (dur !== op.dur && op.succs.some((s) => drawsAt(s) < end)) return undefined;
        if (
          enforceGap &&
          all.some((x) =>
            closeAtStations(
              x,
              { path: op.x.path, load: op.load, start, end, station: op.station, raw: op.raw },
              move,
              wash,
            ),
          )
        )
          return undefined;
        const ctx = [...all, ...out];
        const avoid = reserve ? awaited(ops, placed, op) : undefined;
        const needs = bindNeeds(ctx, start, end, op.needs, pools, preferred(ops, op, placed), avoid);
        if (
          !needs ||
          !free(ctx, start, end, {
            path: op.x.path,
            load: op.load,
            needs,
            station: op.station,
            tethered: op.tethered,
          })
        )
          return undefined;
        const heat = bindHeat(ctx, { path: op.x.path, start, end }, op.heat, stateful);
        if (!heat) return undefined;
        const own = {
          path: op.x.path,
          start,
          end,
          load: op.load,
          needs,
          heat,
          station: op.station,
          tethered: op.tethered,
          raw: op.raw,
        };
        out.push(own);
        for (const slice of additionsOf(op, start, end)) {
          // The cook has to be there for it, even in a step that could be left.
          if (slice.load > 0 && windows.length && !inside(windows, slice.start, slice.end)) return undefined;
          if (enforceGap && all.some((x) => closeAtStations(x, slice, move, wash))) return undefined;
          if (!free([...all, ...out], slice.start, slice.end, slice)) return undefined;
          out.push(slice);
        }
      }
      if (reserve) {
        const at = new Map([...placed, ...out.map((p) => [p.path, p] as const)]);
        const mine = new Set(out.map((p) => p.path));
        for (const h of heldIn(ops, at).filter((h) => mine.has(h.by))) {
          const span = { load: 0, needs: [h.need] };
          if (!free([...all, ...out], h.start, h.end, span)) return undefined;
          // Portion draws can leave several waits for the same slot.
          const path = `hold@${JSON.stringify([h.by, h.slot, h.need.lane, h.start, h.end])}`;
          out.push({ ...span, path, start: h.start, end: h.end, heat: [], hold: true });
        }
      }
      return out;
    };
    // Besides the upper bound and just before each placed task, a heated item may need room for a preheat before a placed task.
    const lead = (op: Op) => Math.max(0, ...op.heat.map((h) => h.lead));
    const earliest = Math.min(0, ...all.map((x) => x.start));
    // Before everything, with room for any member's preheat: fits unless the group's own members clash over an item.
    const first = Math.min(upper, earliest - Math.max(0, ...members.map(({ op, off }) => lead(op) + op.dur + off)));
    // A task that has to stay inside a window, or reach one, is at its latest against an edge: try each edge for every member.
    const edges = windows.flatMap((w) => w);
    const candidates = [
      ...new Set([
        upper,
        first,
        ...all.flatMap((x) =>
          members.flatMap(({ op, off }) => [
            x.start - op.dur - off,
            ...(move > 0 ? [x.start - op.dur - off - move] : []),
            ...(wash > 0
              ? [x.start - op.dur - off - wash, ...(move > 0 ? [x.start - op.dur - off - wash - move] : [])]
              : []),
            ...(op.heat.length && x.heat.length ? [x.start - lead(op) - op.dur - off] : []),
          ]),
        ),
        ...members.flatMap(({ op, off }) => edges.flatMap((edge) => [edge - off, edge - off - op.dur])),
      ]),
    ]
      .filter((c) => c <= upper)
      .sort((a, b) => b - a);
    // A control edge with a placed partner fixes the group's anchor; the data bounds still have to allow it.
    const pinned = controlStart(members, placed);
    const pinnedFit =
      pinned !== undefined && pinned <= upper && pinned >= lower ? tryAt(pinned, keep, false) : undefined;
    let fit: Placed[] | undefined = pinnedFit;
    if (!fit) for (const c of candidates) if ((fit = tryAt(c))) break;
    // Where no slot keeps the vessel free, the storage limits win: place it anyway, and the timeline says so.
    if (!fit && keep) for (const c of candidates) if ((fit = tryAt(c, false))) break;
    if (!fit) {
      const forcedFit = members.map(({ op, off }) => ({
        path: op.x.path,
        start: first + off,
        end: first + off + op.dur,
        load: op.load,
        needs: overbooked([], first + off, first + off + op.dur, op.needs, pools),
        station: op.station,
        tethered: op.tethered,
        raw: op.raw,
        heat: op.heat.map((h) => ({
          lane: h.lane,
          item: 0,
          state: h.state,
          sets: h.sets,
          units: h.exclusive ? stateful.get(h.lane)!.items[0]! : h.units,
          lead: h.lead,
        })),
      }));
      fit = [...forcedFit, ...members.flatMap(({ op, off }) => additionsOf(op, first + off, first + off + op.dur))];
    }
    if (pinnedFit === undefined && mode === "relaxed" && members.some((m) => m.op.load > 0)) {
      const steps = Array.from({ length: RELAXED_REACH / RELAXED_STEP + 1 }, (_, i) => upper - i * RELAXED_STEP);
      const inWindow = (c: number) => members.every(({ op, off }) => windowSpan(windows, op, c + off) !== undefined);
      for (const c of [...new Set([...candidates, ...steps])]
        .filter((c) => c <= upper && c >= lower && inWindow(c))
        .sort((a, b) => b - a)) {
        const calm = headroom(
          all,
          members.flatMap(({ op, off }) => [
            { start: c + off, end: c + off + op.dur, load: op.load },
            ...additionsOf(op, c + off, c + off + op.dur),
          ]),
        )
          ? tryAt(c)
          : undefined;
        if (calm) {
          fit = calm;
          break;
        }
      }
    }
    for (const p of fit) placed.set(p.path, p);
    done.add(g);
  }
  return [...placed.values()].filter((p) => !p.hold);
}

/** The types a placed step will take food from, for another step than `op` that isn't placed yet. */
function awaited(ops: Map<string, Op>, placed: ReadonlyMap<string, Placed>, op: Op): Set<string> {
  const lanes = new Set<string>();
  for (const [path, taker] of placed) {
    const consumer = ops.get(path);
    if (!consumer || consumer.action) continue;
    for (const need of taker.needs) {
      for (const slot of need.vessels?.keys() ?? []) {
        const from = consumer.preds.filter(
          (e) => must(ops, e.op).needs.some((w) => w.slot === slot) && sharesSlotScope(must(ops, e.op), consumer),
        );
        if (from.some((e) => e.op !== op.x.path && !placed.has(e.op))) lanes.add(need.lane);
      }
    }
  }
  return lanes;
}

/** The vessel type each of the op's slots is taken from by a placed step that draws on it. */
function preferred(ops: ReadonlyMap<string, Op>, op: Op, placed: ReadonlyMap<string, Placed>): Map<string, string> {
  const lanes = new Map<string, string>();
  if (!op.needs.length || op.action) return lanes;
  for (const { op: path } of op.succs) {
    const taker = placed.get(path);
    if (!taker?.needs.length || !sharesSlotScope(op, must(ops, path))) continue;
    for (const need of taker.needs)
      if (need.vessels) for (const slot of need.vessels.keys()) lanes.set(slot, need.lane);
  }
  return lanes;
}

/**
 * Where the group's control edges fix its anchor (its latest member start), given the partners placed: undefined
 * when none of them is placed yet, or when two edges ask for different anchors (the data bounds decide then).
 */
function controlStart(
  members: readonly { readonly op: Op; readonly off: number }[],
  at: ReadonlyMap<string, Placed>,
): number | undefined {
  let anchor: number | undefined;
  for (const { op, off } of members)
    for (const c of op.control) {
      const partner = at.get(c.op);
      if (!partner) continue;
      const start = (c.kind === "start-when" ? partner.start + c.offset : partner.end - op.dur) - off;
      if (anchor === undefined) anchor = start;
      else if (anchor !== start) return undefined;
    }
  return anchor;
}

interface TetherTask {
  readonly path?: string | undefined;
  readonly load: number;
  readonly station?: string | undefined;
  readonly tethered?: true | undefined;
  readonly addition?: { readonly to: string } | undefined;
}

/** The step a task belongs to: an interjection's slice belongs to the step it enters.
 * @experimental
 */
export const stepOfTask = (t: TetherTask): string | undefined => t.addition?.to ?? t.path;

/** Check whether overlapping tasks would pull the cook away from a required station.
 * Parts of the same step can overlap. If a technique ties the cook to a station,
 * other work that needs the cook must share that known station.
 * @experimental
 */
export function breaksTether(a: TetherTask, b: TetherTask): boolean {
  const [stepA, stepB] = [stepOfTask(a), stepOfTask(b)];
  if (stepA !== undefined && stepA === stepB) return false;
  if (!(a.tethered === true && b.load > 0) && !(b.tethered === true && a.load > 0)) return false;
  return a.station === undefined || b.station === undefined || a.station !== b.station;
}

/** @experimental */
export interface GapTask extends TetherTask {
  readonly start: number;
  readonly end: number;
  readonly raw?: true | undefined;
}

/** Seconds two tasks must leave between them: the walk across stations, plus the wash when the earlier one handled raw food.
 * @experimental
 */
export function gapNeeded(earlier: GapTask, later: GapTask, move: number, wash: number): number {
  const walk =
    earlier.station !== undefined && later.station !== undefined && earlier.station !== later.station ? move : 0;
  return walk + (wash > 0 && earlier.raw === true ? wash : 0);
}

/** Whether two loaded tasks of different steps that don't overlap leave less than the gap they need between them.
 * @experimental
 */
export function closeAtStations(a: GapTask, b: GapTask, move: number, wash: number): boolean {
  if (!(a.load > 0 && a.end > a.start)) return false;
  if (!(b.load > 0 && b.end > b.start)) return false;
  const [stepA, stepB] = [stepOfTask(a), stepOfTask(b)];
  if (stepA !== undefined && stepA === stepB) return false;
  if (a.start < b.end && b.start < a.end) return false;
  const [earlier, later] = a.end <= b.start ? [a, b] : [b, a];
  const gap = later.start - earlier.end;
  const needed = gapNeeded(earlier, later, move, wash);
  return needed > 0 && gap < needed;
}

/** Whether the cook, equipment and station restrictions permit this placement.
 * @experimental
 */
export function free(
  placed: readonly Placed[],
  start: number,
  end: number,
  op: TetherTask & { readonly needs: readonly Need[] },
  checkTether = true,
): boolean {
  return blockingResource(placed, start, end, op, checkTether) === undefined;
}

/** The equipment name used for shared capacity conflicts.
 * @experimental
 */
export const equipmentResource = (lane: string) => `the ${lane}`;

/** The first resource preventing this placement, or undefined when it fits.
 * @experimental
 */
export function blockingResource(
  placed: readonly Placed[],
  start: number,
  end: number,
  op: TetherTask & { readonly needs: readonly Need[] },
  checkTether: boolean,
  occupancy?: Occupancy,
): string | undefined {
  if (end < start) return undefined;
  // A named use at a single instant can conflict with another use or a
  // vessel wait strictly containing that instant. It adds no pooled load.
  const overlapping = placed.filter((x) => x.start < end && x.end > start && x.end >= x.start);
  for (const need of op.needs) {
    const occupied = need.batchItems?.find((id) =>
      overlapping.some((x) => x.needs.some((n) => n.batchItems?.includes(id))),
    );
    if (occupied) return equipmentResource(occupied);
  }
  if (end === start) return undefined;
  const over = overlapping.filter((x) => x.end > x.start);
  if (!over.length) return undefined;

  const person = occupancy?.(stepOfTask(op));
  const points = [start, ...over.map((x) => x.start).filter((s) => s > start)];

  for (const t of points) {
    const at = over.filter((x) => x.start <= t && x.end > t);
    // Two unassigned tasks have no known person in common. Equipment still applies.
    const own =
      occupancy === undefined ? at : at.filter((x) => person !== undefined && occupancy(stepOfTask(x)) === person);

    if (checkTether && own.some((x) => breaksTether(op, x))) return person?.name ?? "the cook";
    if (op.load > 0 && own.reduce((s, x) => s + x.load, 0) + op.load > 100) return person?.name ?? "the cook";

    // Equipment remains shared across all people.
    for (const need of op.needs) {
      const used = at.reduce(
        (s, x) => s + x.needs.filter((n) => n.lane === need.lane).reduce((a, n) => a + n.units, 0),
        0,
      );
      if (used + need.units > need.capacity) return equipmentResource(need.lane);
    }
  }
  return undefined;
}

/** @experimental */
export const holdsOf = (stateful: StatefulLanes, lane: string, item: number) => stateful.get(lane)?.items[item] ?? 1;

/** One task's use of one item.
 * @experimental
 */
export interface Slice {
  readonly path: string;
  readonly start: number;
  readonly end: number;
  readonly units: number;
  readonly state: string;
  readonly sets: boolean;
  readonly lead: number;
}

/** @experimental */
export const slicesOf = (placed: readonly Placed[], lane: string, item: number): Slice[] =>
  placed.flatMap((p) =>
    p.end > p.start
      ? p.heat
          .filter((h) => h.lane === lane && h.item === item)
          .map((h) => ({
            path: p.path,
            start: p.start,
            end: p.end,
            units: h.units,
            state: h.state,
            sets: h.sets,
            lead: h.lead,
          }))
      : [],
  );

/** At a shared start, steps that set the state come before steps that need it.
 * @experimental
 */
export const byHeatStart = (a: Slice, b: Slice) =>
  a.start - b.start || Number(b.sets) - Number(a.sets) || cmpStr(a.path, b.path);

/** Consecutive uses of each state on one item, including across idle gaps.
 * @experimental
 */
export function heatRuns(slices: Slice[]): [Slice, ...Slice[]][] {
  const runs: [Slice, ...Slice[]][] = [];
  for (const t of slices.sort(byHeatStart)) {
    const run = runs.at(-1);
    if (run && run[0].state === t.state) run.push(t);
    else runs.push([t]);
  }
  return runs;
}

/**
 * Problems on one item: over capacity, two states at once, and runs of a state that nothing heats it
 * for. Placement reserves room for a missing preheat and validation reports it. A replan already
 * orders the planned preheats, so a candidate slot only needs the simultaneous-use checks.

 * @experimental
 */
export function itemProblems(
  slices: readonly Slice[],
  holds: number,
  name: string,
  check: "reserve" | "validate" | "overlap",
): string[] {
  const out: string[] = [];
  const order = [...slices].sort(byHeatStart);
  let state: string | undefined;
  order.forEach((t, i) => {
    const at = order.slice(0, i).filter((x) => x.end > t.start);
    if (at.reduce((s, x) => s + x.units, 0) + t.units > holds) out.push(`${t.path}: over-books the ${name}`);
    const clash = at.find((x) => x.state !== t.state);
    if (clash)
      out.push(`${t.path}: needs the ${name} at ${setting(t.state)} while ${clash.path} needs ${setting(clash.state)}`);
    if (check === "overlap" || t.state === state) return;
    state = t.state;
    if (t.sets) return;
    if (check === "validate") out.push(`${t.path}: the ${name} isn't heated to ${setting(t.state)} first`);
    else {
      const blocker = order.find((x) => x !== t && x.start < t.start && x.end > t.start - t.lead);
      if (blocker) out.push(`${t.path}: no room to heat the ${name} to ${setting(t.state)} after ${blocker.path}`);
    }
  });
  return out;
}

/** Binds each heat need to the first item where the task fits, given what's placed; undefined if one doesn't fit anywhere. */
function bindHeat(
  placed: readonly Placed[],
  at: { readonly path: string; readonly start: number; readonly end: number },
  needs: readonly HeatNeed[],
  stateful: StatefulLanes,
): Heat[] | undefined {
  const out: Heat[] = [];
  for (const need of needs) {
    const lane = stateful.get(need.lane)!;
    const item = lane.items.findIndex((holds, i) => {
      const units = need.exclusive ? holds : need.units;
      if (units > holds) return false;
      const me = { ...at, units, state: need.state, sets: need.sets, lead: need.lead };
      const others = slicesOf(placed, need.lane, i);
      return !itemProblems([...others, me], holds, need.lane, "reserve").length;
    });
    if (item < 0) return undefined;
    out.push({
      lane: need.lane,
      item,
      state: need.state,
      sets: need.sets,
      units: need.exclusive ? lane.items[item]! : need.units,
      lead: need.lead,
    });
  }
  return out;
}

/** The inferred preheats: one before each run of a state on an item that no step of the recipe sets.
 * @experimental
 */
export function preheats(placed: readonly Placed[], stateful: StatefulLanes): Placed[] {
  const out: Placed[] = [];
  for (const [lane, { items, preheat }] of stateful) {
    items.forEach((holds, item) => {
      const name = resourceOf({ lane, item }, stateful);
      let n = 0;
      for (const [t] of heatRuns(slicesOf(placed, lane, item))) {
        if (t.sets) continue;
        out.push({
          path: `preheat@${name}${++n > 1 ? `#${n}` : ""}`,
          start: t.start - preheat.typ,
          end: t.start,
          load: 0,
          needs: [],
          heat: [{ lane, item, state: t.state, sets: true, units: holds, lead: preheat.typ }],
          action: { kind: "preheat", target: name, range: rangeOf(preheat) },
        });
      }
    });
  }
  return out;
}

// Only recipe steps can be the destination of an inferred walk.
const handsOnStep = (p: Placed) => !p.addition && !p.action && p.load > 0 && p.end > p.start;

/** A recorded arrival establishes the station until another hands-on step begins.
 * Rounding can give a walk zero duration. If several cooks arrive together,
 * prefer the required station.
 * @experimental
 */
export function lastWalk(placed: readonly Placed[], station: string | undefined, start: number): Placed | undefined {
  if (station === undefined) return;
  let walk: Placed | undefined;
  let latestStart = -Infinity;
  for (const step of placed) {
    if (handsOnStep(step) && step.start < start) latestStart = Math.max(latestStart, step.start);
    if (step.action?.kind !== "move" || step.end > start) continue;
    if (!walk || step.end > walk.end || (step.end === walk.end && step.station === station)) walk = step;
  }
  return walk && latestStart < walk.end ? walk : undefined;
}

/** Find the last hands-on step before a change of station. Overlapping work
 * or a whole passive step in the gap means no walk is needed.
 * @experimental
 */
export function moveOrigin(
  placed: readonly Placed[],
  station: string | undefined,
  start: number,
  close?: ReadonlySet<string>,
): { end: number; recordedWalk: boolean } | undefined {
  if (station === undefined) return;
  const walk = lastWalk(placed, station, start);
  let from: Placed | undefined;
  let closeEnd = -Infinity;
  for (const step of placed) {
    if (step.start >= start || !handsOnStep(step)) continue;
    if (step.end > start) return;
    if (close?.has(step.path)) closeEnd = Math.max(closeEnd, step.end);
    if (!from || step.end > from.end || (step.end === from.end && cmpStr(step.path, from.path) < 0)) from = step;
  }
  // Preserve an immediate handoff from any last recipe step. A recorded walk
  // can establish the station even when it ends alongside that step.
  if (from?.end === closeEnd) return;
  // Another cook finishing work already underway can delay a new walk but
  // cannot undo a recorded arrival.
  const origin = walk?.station ?? from?.station;
  if (origin === undefined || origin === station) return;
  const end = Math.max(from?.end ?? -Infinity, walk?.end ?? -Infinity);
  if (placed.some((p) => p.load === 0 && p.end > p.start && end <= p.start && p.end <= start)) return;
  return { end, recordedWalk: walk !== undefined };
}

/**
 * Insert a move when the cook changes stations and the gap allows it.
 * Try the slot just before the next step, then the slot just after the previous one.
 * Use the first slot that respects availability, other work and station restrictions.
 * @experimental
 */
export function movesFor(placed: readonly Placed[], move: number, windows: readonly Window[]): Placed[] {
  if (move <= 0) return [];
  const ordered = placed
    .filter((p) => handsOnStep(p) && p.station !== undefined)
    .sort((a, b) => a.start - b.start || cmpStr(a.path, b.path));
  const numbers = new Map<string, number>();
  const out: Placed[] = [];
  for (const b of ordered) {
    const station = b.station;
    if (station === undefined) continue;
    const from = moveOrigin(placed, station, b.start);
    if (!from || b.start - from.end < move) continue;
    let at: readonly [number, number] | undefined;
    for (const [start, end] of [
      [b.start - move, b.start],
      [from.end, from.end + move],
    ] as const) {
      if (windows.length && !inside(windows, start, end)) continue;
      // An addition to a step running alongside needs the cook too.
      if (placed.some((x) => x.load > 0 && x.end > x.start && x.start < end && x.end > start)) continue;
      const candidate = { path: "move", load: 100, station, tethered: undefined };
      if (placed.some((x) => x.start < end && x.end > start && x.end > x.start && breaksTether(candidate, x))) continue;
      at = [start, end];
      break;
    }
    if (at === undefined) continue;
    const n = (numbers.get(station) ?? 0) + 1;
    numbers.set(station, n);
    out.push({
      path: `move@${station}${n > 1 ? `#${n}` : ""}`,
      start: at[0],
      end: at[1],
      load: 100,
      needs: [],
      heat: [],
      station,
      action: { kind: "move", target: station, range: { min: move, max: move } },
    });
  }
  return out;
}

/**
 * After direct contact with raw food, find the next step that needs the cook.
 * Try to place a hand wash at the sink immediately after the raw step.
 * Otherwise, try to finish just before the next step or the walk to its station.
 * Skip the wash if neither slot fits.
 * @experimental
 */
export function washesFor(placed: readonly Placed[], wash: number, move: number, windows: readonly Window[]): Placed[] {
  if (wash <= 0) return [];
  const rawTasks = placed
    .filter((p) => p.raw === true && !p.addition)
    .sort((a, b) => a.start - b.start || a.end - b.end || cmpStr(a.path, b.path));
  const loadedSteps = placed
    .filter((p) => p.load > 0 && p.end > p.start && p.action === undefined)
    .sort((a, b) => a.start - b.start || a.end - b.end || cmpStr(a.path, b.path));
  const made: Placed[] = [];
  for (const r of rawTasks) {
    const step = stepOfTask(r);
    const n = loadedSteps.find((p) => p.start >= r.end && stepOfTask(p) !== step);
    if (n === undefined) continue;
    const walk = n.station !== undefined && r.station !== undefined && n.station !== r.station ? move : 0;
    const used = [...placed, ...made];
    for (const [start, end] of [
      [r.end, r.end + wash],
      [n.start - walk - wash, n.start - walk],
    ] as const) {
      if (start < r.end || end > n.start) continue;
      if (windows.length && !inside(windows, start, end)) continue;
      if (used.some((x) => x.load > 0 && x.end > x.start && x.start < end && x.end > start)) continue;
      const candidate = { path: "wash@sink", load: 100, station: "sink" };
      if (used.some((x) => x.start < end && x.end > start && x.end > x.start && breaksTether(candidate, x))) continue;
      made.push({
        path: "wash@sink",
        start,
        end,
        load: 100,
        needs: [],
        heat: [],
        station: "sink",
        action: { kind: "wash", target: "sink", range: { min: wash, max: wash } },
      });
      break;
    }
  }
  return made
    .sort((a, b) => a.start - b.start || a.end - b.end || cmpStr(a.path, b.path))
    .map((p, i) => ({ ...p, path: `wash@sink${i > 0 ? `#${i + 1}` : ""}` }));
}
