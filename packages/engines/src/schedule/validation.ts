import { type Expansion, type Library } from "../core/index.ts";
import { fmt } from "./fmt.ts";
import { assignmentOf, occupancyOf, type Occupancy, type People } from "./people.ts";
import {
  type Edge,
  type Window,
  type ScheduleOptions,
  type Goals,
  type Timeline,
  GRID,
  WINDOW,
  CEILING,
  type Pools,
  type Heat,
  type StatefulLanes,
  type Op,
  type Placed,
  resourceOf,
  itemOf,
  must,
  cmpStr,
} from "./model.ts";
import { lagOf, additionsOf } from "./interjections.ts";
import { heldStorageSteps, keptAhead } from "./storage-plan.ts";
import { freshnessMax, buildOps, addCleanings, statefulLanes, overbooked } from "./operations.ts";
import {
  buildGroups,
  stepOfTask,
  breaksTether,
  free,
  blockingResource,
  holdsOf,
  slicesOf,
  itemProblems,
} from "./placement.ts";
import { loadIn, windowProblem, windowsOf, heldIn } from "./availability.ts";

/** @experimental */
export function measure(ops: Map<string, Op>, placed: readonly Placed[]): Goals {
  const at = new Map(placed.map((p) => [p.path, p]));
  let F = 0;
  for (const op of ops.values()) {
    const me = at.get(op.x.path)!;
    for (const s of op.succs) {
      const c = must(at, s.op);
      const max = freshnessMax(op, s);
      if (max) F += (c.start + lagOf(s, must(ops, s.op), c.end - c.start).last - me.end) / max;
    }
    if (op.deadline?.max) F += (op.deadline.at - me.end) / op.deadline.max;
  }
  const loaded = placed.filter((p) => p.load > 0 && p.end > p.start);
  const S = loaded.length ? -Math.min(...loaded.map((p) => p.start)) : 0;
  let O = 0;
  if (loaded.length) {
    const from = Math.floor((Math.min(...loaded.map((p) => p.start)) - WINDOW) / GRID) * GRID;
    for (let w = from; w < 0; w += GRID) O += Math.max(0, loadIn(loaded, w, w + WINDOW) / 100 - CEILING * WINDOW);
  }
  return { F: Math.round(F * 1000) / 1000, S, O: Math.round(O) };
}

/** A group's unavoidable wait can extend an edge's storage limit for validation.
 * @experimental
 */
export function allowedWait(from: string, edge: Edge, forced: ReadonlyMap<string, number>) {
  return edge.max === undefined ? undefined : Math.max(edge.max, forced.get(`${from}→${edge.op}`) ?? 0);
}

const IMPUTED_NOTE = " (imputed: no storage limit is written; set one on the recipe)";

/** Check order, storage, output deadlines, resource capacity, equipment states and the cook's availability.
 * @experimental
 */
export function validate(
  ops: Map<string, Op>,
  placed: readonly Placed[],
  forced: ReadonlyMap<string, number>,
  stateful: StatefulLanes,
  windows: readonly Window[],
  occupancy?: Occupancy,
): string[] {
  const at = new Map(placed.map((p) => [p.path, p]));
  const out: string[] = [];
  for (const op of ops.values()) {
    const me = at.get(op.x.path)!;
    const person = occupancy?.(op.x.path) ?? op.person;
    const subject = { node: op.x.path, load: op.load, safe: op.safe };
    const problems = windowProblem(windows, subject, me);

    if (person !== undefined && !problems.length) problems.push(...windowProblem(person.windows, subject, me));

    out.push(...problems.map((issue) => (person === undefined ? issue : `${person.name}: ${issue}`)));
    for (const c of op.control) {
      const partner = at.get(c.op);
      if (!partner) continue;
      if (c.kind === "start-when") {
        const gap = me.start - (partner.start + c.offset);
        if (gap !== 0)
          out.push(
            `${op.x.path}: should start ${c.offset ? `${fmt(c.offset)} after ${c.op}` : `when ${c.op}`} starts, but starts ${fmt(Math.abs(gap))} ${gap > 0 ? "later" : "earlier"}`,
          );
      } else {
        const gap = me.end - partner.end;
        if (gap !== 0)
          out.push(
            `${op.x.path}: should finish together with ${c.op}, but ends ${fmt(Math.abs(gap))} ${gap > 0 ? "later" : "earlier"}`,
          );
      }
    }
    for (const s of op.succs) {
      const c = must(at, s.op);
      const lag = lagOf(s, must(ops, s.op), c.end - c.start);
      const wait = c.start + lag.last - me.end;
      const allowed = allowedWait(op.x.path, s, forced);
      if (c.start + lag.first < me.end)
        out.push(s.enters ? `${s.op} needs ${op.x.path} before it ends` : `${s.op} starts before ${op.x.path} ends`);
      else if (allowed !== undefined && wait > allowed)
        out.push(
          `${op.x.path}: waits ${fmt(wait)} for ${s.op}, but keeps ${fmt(s.max!)}${s.imputed ? IMPUTED_NOTE : ""}`,
        );
    }
    if (op.deadline) {
      if (me.end > op.deadline.at) out.push(`${op.x.path}: ends after serving`);
      else if (op.deadline.max !== undefined && op.deadline.at - me.end > op.deadline.max)
        out.push(
          `${op.x.path}: ready ${fmt(op.deadline.at - me.end)} before serving, but keeps ${fmt(op.deadline.max)}${op.deadline.imputed ? IMPUTED_NOTE : ""}`,
        );
    }
  }
  // Loads only rise when a task starts, so checking each task against those that started before it covers every instant.
  const order = [...placed].sort((a, b) => a.start - b.start || cmpStr(a.path, b.path));
  order.forEach((p, i) => {
    const resource = blockingResource(order.slice(0, i), p.start, p.end, p, false, occupancy);
    if (resource !== undefined)
      out.push(`${p.path}: over-books ${occupancy === undefined ? "the cook or equipment" : resource}`);
  });
  const tetherSeen = new Set<string>();
  const running = placed.filter((p) => p.end > p.start).sort((a, b) => a.start - b.start || cmpStr(a.path, b.path));
  for (let i = 0; i < running.length; i++) {
    const a = running[i];
    if (a === undefined) continue;
    for (let j = i + 1; j < running.length; j++) {
      const b = running[j];
      if (b === undefined) continue;
      if (b.start >= a.end) break;
      if (occupancy !== undefined && occupancy(stepOfTask(a)) !== occupancy(stepOfTask(b))) continue;
      if (!breaksTether(a, b)) continue;
      const aTethered = a.tethered === true;
      const tethered = aTethered ? a : b;
      const other = aTethered ? b : a;
      const otherPath = other.addition?.to ?? other.path;
      const tetheredPath = tethered.addition?.to ?? tethered.path;
      const key = [otherPath, tetheredPath].sort(cmpStr).join("\u0000");
      if (tetherSeen.has(key)) continue;
      tetherSeen.add(key);
      const person = occupancy?.(tetheredPath);
      const who = person?.name ?? "the cook";
      out.push(
        tethered.station === undefined
          ? `${otherPath}: needs ${who} while ${tetheredPath} keeps them there`
          : `${otherPath}: needs ${who} while ${tetheredPath} keeps them at the ${tethered.station}`,
      );
    }
  }
  out.push(...vesselProblems(ops, placed, at));
  for (const [lane, { items }] of stateful) {
    items.forEach((holds, item) =>
      out.push(...itemProblems(slicesOf(placed, lane, item), holds, resourceOf({ lane, item }, stateful), "validate")),
    );
  }
  return out;
}

/** The ops less the cleanings the timeline doesn't hold: the variant it was placed from may have had none there (#388).
 * @experimental
 */
export function heldCleanings(ops: Map<string, Op>, timeline: Timeline): Map<string, Op> {
  const held = new Set(timeline.tasks.map((t) => t.node));
  const drop = new Set([...ops].flatMap(([p, o]) => (o.cleaning && !held.has(p) ? [p] : [])));
  if (!drop.size) return ops;
  return new Map(
    [...ops]
      .filter(([p]) => !drop.has(p))
      .map(([p, o]): [string, Op] => [
        p,
        { ...o, preds: o.preds.filter((e) => !drop.has(e.op)), succs: o.succs.filter((e) => !drop.has(e.op)) },
      ]),
  );
}

/**
 * Checks a timeline (e.g. one shifted or edited by hand) against the hard constraints.
 * A complete people map, when provided, supersedes the service-only roster.
 * @experimental
 */
export function validateTimeline(
  exp: Expansion,
  lib: Library,
  timeline: Timeline,
  opts: ScheduleOptions & { readonly people?: People } = {},
): string[] {
  const occupancy = opts.people === undefined ? undefined : occupancyOf(timeline, opts.people);
  if (Array.isArray(occupancy)) return occupancy;

  const stateful = statefulLanes(opts);
  const bindings = opts.people ? { ...opts, service: { ...opts.service, people: opts.people } } : opts;
  const built = buildOps(exp, lib, bindings, stateful, []);
  const serviceIssues = [...built.serviceIssues];
  for (const { node, assignment } of timeline.tasks) {
    if (!assignment) continue;
    const expected = assignmentOf(built.ops.get(node)).assignment;
    if (
      (assignment.person !== undefined && assignment.person !== expected?.person) ||
      (assignment.station !== undefined && assignment.station !== expected?.station)
    )
      serviceIssues.push(`${node}: service assignment differs from this Cook's bindings`);
  }
  const kept = heldCleanings(addCleanings(keptAhead(built.ops, storedBy(timeline)), opts, stateful), timeline);
  const ops = heldStorageSteps(kept, timeline, lib, opts.lexicon);
  const { pools } = built;
  const forced = new Map<string, number>();
  buildGroups(ops, forced, pools);
  return [
    ...serviceIssues,
    ...validate(ops, placedOf(ops, timeline, stateful, pools), forced, stateful, windowsOf(opts.available), occupancy),
  ];
}

/** The steps whose output the timeline stores.
 * @experimental
 */
export const storedBy = (timeline: Timeline): Set<string> =>
  new Set(timeline.tasks.flatMap((t) => (t.stored === undefined ? [] : [t.node])));

/** Each output that waits in a vessel while the steps and the other waits need every item of its type.
 * @experimental
 */
export function vesselProblems(
  ops: Map<string, Op>,
  placed: readonly Placed[],
  at: ReadonlyMap<string, Placed>,
): string[] {
  const taken = [...placed];
  return heldIn(ops, at)
    .sort((a, b) => a.start - b.start || cmpStr(a.by, b.by))
    .flatMap(({ by, start, end, need }) => {
      const span = { path: by, start, end, load: 0, needs: [need], heat: [] };
      if (free(taken, start, end, span)) {
        taken.push(span);
        return [];
      }
      return [`${by}: its output waits ${fmt(end - start)} in a ${need.lane} that another step needs`];
    });
}

/** @experimental */
export const isTransition = (node: string) => node.startsWith("move@") || node.startsWith("wash@");

/** The station a move or wash task works at, from its node name (`move@stove`, `wash@sink#2`).
 * @experimental
 */
export const taskStation = (node: string): string | undefined => {
  const prefix = node.startsWith("move@") ? "move@" : node.startsWith("wash@") ? "wash@" : undefined;
  return prefix === undefined ? undefined : node.slice(prefix.length).split("#")[0];
};

/** A timeline's tasks as the scheduler's `Placed`, with each stateful need bound as the task's resources say.
 * @experimental
 */
export function placedOf(ops: Map<string, Op>, timeline: Timeline, stateful: StatefulLanes, pools: Pools): Placed[] {
  const bound: Placed[] = [];
  return timeline.tasks.flatMap((t): Placed[] => {
    const op = ops.get(t.node);
    // An inferred preheat sets each stateful resource it names, with the item to itself; a move or wash sets no heat.
    const heat: Heat[] = isTransition(t.node)
      ? []
      : t.inferred
        ? Object.entries(t.settings ?? {}).flatMap(([r, state]): Heat[] => {
            const lane = [...stateful.keys()].find((l) => r === l || r.startsWith(`${l} `));
            if (!lane) return [];
            const item = itemOf(lane, [r]);
            return [
              {
                lane,
                item,
                state,
                sets: true,
                units: holdsOf(stateful, lane, item),
                lead: stateful.get(lane)!.preheat.typ,
              },
            ];
          })
        : (op?.heat ?? []).map((h) => {
            const item = itemOf(h.lane, t.resources);
            return {
              lane: h.lane,
              item,
              state: h.state,
              sets: h.sets,
              units: h.exclusive ? holdsOf(stateful, h.lane, item) : h.units,
              lead: h.lead,
            };
          });
    // A slot is served by the types the task's resources name.
    const wants = (op?.needs ?? []).map((w) => {
      const named = w.lanes.filter((l) => t.resources.includes(l));
      return named.length ? { ...w, lanes: named } : w;
    });
    const needs = overbooked(bound, t.start, t.end, wants, pools);
    const own = {
      path: t.node,
      start: t.start,
      end: t.end,
      load: t.load,
      needs,
      heat,
      station: taskStation(t.node) ?? op?.station,
      tethered: op?.tethered,
      raw: op?.raw,
    };
    bound.push(own);
    return [own, ...(op ? additionsOf(op, t.start, t.end) : [])];
  });
}
