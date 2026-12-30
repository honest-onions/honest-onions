import { add, ceil, mul, neg, rat, toNumber, ZERO } from "@honestonions/recipe-schema";
import { taskSettings } from "../core/index.ts";
import { fmt } from "./fmt.ts";
import { type Occupancy, ownerBindingIssue } from "./people.ts";
import { stationBindingIssue } from "./stations.ts";
import {
  type Edge,
  type Window,
  type Goals,
  type Timeline,
  type ScheduleOptions,
  type Task,
  GRID,
  WINDOW,
  WINDOW_ALLOWANCE,
  type Pools,
  type Heat,
  type Need,
  type StatefulLanes,
  type Op,
  type Placed,
  resourceOf,
  itemOf,
  unusedTaskId,
  must,
  cmpStr,
} from "./model.ts";
import { lagOf, additionsOf } from "./interjections.ts";
import { bindNeeds, freshnessMax, overbooked } from "./operations.ts";
import {
  stepOfTask,
  breaksTether,
  free,
  blockingResource,
  equipmentResource,
  holdsOf,
  slicesOf,
  itemProblems,
} from "./placement.ts";
import {
  inferredWindowProblems,
  loadIn,
  opWindowProblems,
  heldIn,
  vesselWaitIssue,
  windowMessages,
} from "./availability.ts";

/** @experimental */
export function measure(ops: Map<string, Op>, placed: readonly Placed[]): Goals {
  const at = new Map(placed.map((p) => [p.path, p]));
  let freshness = ZERO;
  let fallback = 0;
  const countWait = (wait: number, max: number) => {
    if (Number.isInteger(wait) && Number.isInteger(max)) {
      freshness = add(freshness, rat(wait, max));
    } else {
      // Duration conversion can overflow and callers can supply fractional windows.
      // Preserve numeric division there. A finite wait over an infinite limit adds zero.
      fallback += wait / max;
    }
  };
  for (const op of ops.values()) {
    const me = at.get(op.x.path)!;
    for (const s of op.succs) {
      const c = must(at, s.op);
      const max = freshnessMax(op, s);
      if (max) {
        const wait = c.start + lagOf(s, must(ops, s.op), c.end - c.start).last - me.end;
        countWait(wait, max);
      }
    }
    if (op.deadline?.max) countWait(op.deadline.at - me.end, op.deadline.max);
  }
  // Round the sum to thousandths before converting to a number. floor(x + ½)
  // also rounds ties toward positive infinity when a late replan has negative waits.
  const shifted = add(mul(freshness, rat(1000)), rat(1, 2));
  const thousandths =
    fallback === 0 ? toNumber(neg(ceil(neg(shifted)))) : Math.round((toNumber(freshness) + fallback) * 1000);
  const loaded = placed.filter((p) => p.load > 0 && p.end > p.start);
  const S = loaded.length ? -Math.min(...loaded.map((p) => p.start)) : 0;
  let excess = 0;
  if (loaded.length) {
    const from = Math.floor((Math.min(...loaded.map((p) => p.start)) - WINDOW) / GRID) * GRID;
    for (let w = from; w < 0; w += GRID) excess += Math.max(0, loadIn(loaded, w, w + WINDOW) - WINDOW_ALLOWANCE);
  }
  return { F: thousandths / 1000, S, O: Math.round(excess / 100) };
}

/** A group's unavoidable wait can extend an edge's storage limit for validation.
 * @experimental
 */
export function allowedWait(from: string, edge: Edge, forced: ReadonlyMap<string, number>) {
  if (edge.max === undefined) return undefined;
  const wait = Math.max(edge.max, forced.get(`${from}→${edge.op}`) ?? 0);
  return Math.min(wait, edge.groupedMax ?? wait);
}

const IMPUTED_NOTE = " (imputed: no storage limit is written; set one on the recipe)";

const overbooking = (node: string, resource = "the cook or equipment") => `${node}: over-books ${resource}`;
const tetherNeed = (other: string, who: string) => `${other}: needs ${who}`;
const tetherLimit = (node: string, station: string | undefined) =>
  ` while ${node} keeps them ${station === undefined ? "there" : `at the ${station}`}`;
const tetherConflict = (other: string, node: string, station: string | undefined, who = "the cook") =>
  tetherNeed(other, who) + tetherLimit(node, station);
const forPerson = (issue: string, name?: string) => (name === undefined ? issue : `${name}: ${issue}`);

function operationWindows(op: Op, me: Placed, windows: readonly Window[], occupancy?: Occupancy): string[] {
  const person = occupancy?.(op.x.path) ?? op.person;
  const problems = opWindowProblems(windows, op, me);
  if (person && !problems.length) problems.push(...opWindowProblems(person.windows, op, me));
  return problems.map((issue) => forPerson(issue, person?.name));
}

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
    out.push(...operationWindows(op, me, windows, occupancy));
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
        out.push(
          s.enters && !s.atStart
            ? `${s.op} needs ${op.x.path} before it ends`
            : `${s.op} starts before ${op.x.path} ends`,
        );
      else if (allowed !== undefined && wait > allowed)
        out.push(
          `${op.x.path}: waits ${fmt(wait)} for ${s.op}, but keeps ${fmt(s.groupedMax ?? s.max!)}${s.imputed ? IMPUTED_NOTE : ""}`,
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
  out.push(...workloadProblems(ops, placed, occupancy));
  out.push(...vesselProblems(ops, placed, at));
  for (const [lane, { items }] of stateful) {
    items.forEach((holds, item) =>
      out.push(...itemProblems(slicesOf(placed, lane, item), holds, resourceOf({ lane, item }, stateful), "validate")),
    );
  }
  return out;
}

// Capacity, inferred tasks and station tethers can be checked without a complete recipe timeline.
function workloadProblems(ops: ReadonlyMap<string, Op>, placed: readonly Placed[], occupancy?: Occupancy): string[] {
  const out: string[] = [];
  // Loads only rise when a task starts, so checking each task against those that started before it covers every instant.
  const order = [...placed].sort((a, b) => a.start - b.start || cmpStr(a.path, b.path));
  order.forEach((p, i) => {
    // Additions are already checked with the receiving op.
    if (occupancy && !ops.has(p.path) && !p.addition) {
      const person = occupancy(p.path);
      if (person) {
        const problems = inferredWindowProblems(person.windows, p.path, p);
        out.push(...problems.map((issue) => forPerson(issue, person.name)));
      }
    }
    const resource = blockingResource(order.slice(0, i), p.start, p.end, p, false, occupancy);
    if (resource !== undefined) out.push(overbooking(p.path, occupancy && resource));
  });
  const tetherSeen = new Set<string>();
  const running = placed.filter((p) => p.end > p.start).sort((a, b) => a.start - b.start || cmpStr(a.path, b.path));
  for (let i = 0; i < running.length; i++) {
    const a = running[i];
    if (a === undefined) continue;
    const owner = occupancy?.(stepOfTask(a));
    if (occupancy && !owner) continue;
    for (let j = i + 1; j < running.length; j++) {
      const b = running[j];
      if (b === undefined) continue;
      if (b.start >= a.end) break;
      if (occupancy && owner !== occupancy(stepOfTask(b))) continue;
      if (!breaksTether(a, b)) continue;
      const aTethered = a.tethered === true;
      const tethered = aTethered ? a : b;
      const other = aTethered ? b : a;
      const otherPath = other.addition?.to ?? other.path;
      const tetheredPath = tethered.addition?.to ?? tethered.path;
      const key = [otherPath, tetheredPath].sort(cmpStr).join("\u0000");
      if (tetherSeen.has(key)) continue;
      tetherSeen.add(key);
      out.push(tetherConflict(otherPath, tetheredPath, tethered.station, occupancy?.(tetheredPath)?.name));
    }
  }
  return out;
}

function checkSharedWork(ops: ReadonlyMap<string, Op>, placed: readonly Placed[], occupancy?: Occupancy): boolean {
  return occupancy !== undefined || placed.some((step) => ops.get(step.path)?.person);
}

/** Check the surviving tasks at their original times, without following missing recipe edges.
 * @experimental
 */
export function incompleteWorkIssues(
  ops: ReadonlyMap<string, Op>,
  placed: readonly Placed[],
  windows: readonly Window[],
  occupancy?: Occupancy,
): string[] {
  // Leave the existing solo fallback alone when there are no named owners to check.
  if (!checkSharedWork(ops, placed, occupancy)) return [];
  const out = placed.flatMap((step) => {
    const op = ops.get(step.path);
    return op ? operationWindows(op, step, windows, occupancy) : [];
  });
  return [...out, ...workloadProblems(ops, placed, occupancy)];
}

/** The missing step diagnostic for a recipe, storage or cleaning operation.
 * @experimental
 */
export const missingTaskIssue = (op: Op, path = op.x.path) =>
  `${path}: missing ${op.action?.kind === "clean" ? "cleaning step" : "task"}`;

/** Retain earlier issues except for restored tasks and the checks repeated for this incomplete Cook.
 * @experimental
 */
export function retainedIssues(
  ops: ReadonlyMap<string, Op>,
  placed: readonly Placed[],
  timeline: Timeline,
  opts: ScheduleOptions,
  occupancy?: Occupancy,
): string[] {
  if (!timeline.issues.length) return [];
  // A deleted task can be either side of a conflict. Match the canonical
  // messages for saved names and known paths, independent of the surviving times.
  const tasks = new Map(timeline.tasks.map((t) => [t.node, t]));
  const occupied = new Set([...ops.keys(), ...tasks.keys()]);
  const nodes = [...occupied];
  // The last two tasks for a person may both have been deleted.
  const people = new Set(opts.service?.people?.available.keys());
  for (const task of timeline.tasks) if (task.assignment?.person) people.add(task.assignment.person);
  const shared = checkSharedWork(ops, placed, occupancy);
  const replaced = new Set<string>();
  const deletedWindows: string[] = [];
  // When both tasks are gone, match each half of the tether warning separately
  // so each deleted task needs only one pass over the roster.
  const deletedNeeds = new Set<string>();
  const deletedTethers: string[] = [];
  const paths = new Map(placed.map((step) => [step.path, step.addition?.to ?? step.path]));
  for (const [node, op] of ops) {
    if (tasks.has(node)) {
      replaced.add(missingTaskIssue(op));
      // A different action may previously have occupied this ID. Clear the exact
      // warning for the spare ID replay assigns without touching other operations.
      replaced.add(missingTaskIssue(op, unusedTaskId(node, occupied)));
      continue;
    }
    paths.set(node, node);
    for (const addition of additionsOf(op, 0, op.dur)) paths.set(addition.path, node);
  }
  for (const [path, node] of paths) {
    const messages = Object.values(windowMessages(path));
    if (shared) {
      replaced.add(overbooking(path));
      for (const need of ops.get(path)?.needs ?? []) {
        for (const lane of need.lanes) replaced.add(overbooking(path, equipmentResource(lane)));
      }
      for (const issue of messages) replaced.add(issue);
    }
    const owner = tasks.get(node)?.assignment?.person;
    if (owner) {
      replaced.add(overbooking(path, owner));
      for (const issue of messages) replaced.add(forPerson(issue, owner));
    } else if (!tasks.has(node)) {
      // Only the name can be missing from a deleted step's saved window warning.
      // Its complete path and diagnosis still have to match.
      for (const issue of messages) deletedWindows.push(forPerson(issue, ""));
      for (const person of people) {
        replaced.add(overbooking(path, person));
        if (path === node) deletedNeeds.add(tetherNeed(node, person));
      }
    }
  }
  for (const [node, op] of ops) {
    if (!op.tethered) continue;
    // Deleting the tethered step also removed its old binding. Its place could
    // have been unbound or at any of the kitchen's stations.
    const task = tasks.get(node);
    const possible =
      !task && op.x.node.kind === "op" && op.x.node.place
        ? [undefined, ...(opts.stations?.stations.map((s) => s.id) ?? [])]
        : [savedStation(task, op)];
    if (!task) {
      for (const station of possible) deletedTethers.push(tetherLimit(node, station));
    }
    for (const other of nodes) {
      const owner = task?.assignment?.person ?? tasks.get(other)?.assignment?.person;
      for (const station of possible) {
        if (owner) replaced.add(tetherConflict(other, node, station, owner));
        if (shared) replaced.add(tetherConflict(other, node, station));
      }
    }
  }
  return timeline.issues.filter(
    (issue) =>
      !replaced.has(issue) &&
      !deletedWindows.some((suffix) => issue.endsWith(suffix)) &&
      !deletedTethers.some((suffix) => issue.endsWith(suffix) && deletedNeeds.has(issue.slice(0, -suffix.length))) &&
      !nodes.some((node) => {
        const op = ops.get(node);
        return ownerBindingIssue(issue, node, op) || stationBindingIssue(issue, op?.x);
      }),
  );
}

/** Keep checking the remaining tasks after reporting a deleted cleaning and its missing dependencies.
 * @experimental
 */
export function heldCleanings(ops: Map<string, Op>, timeline: Timeline): Map<string, Op> {
  const held = new Set(timeline.tasks.map((t) => t.node));
  const drop = new Set([...ops].flatMap(([p, o]) => (o.action?.kind === "clean" && !held.has(p) ? [p] : [])));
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

/** The steps whose output the timeline stores.
 * @experimental
 */
export const storedBy = (tasks: readonly Task[]): Map<string, string> =>
  new Map(tasks.flatMap((t) => (t.kind === "step" && t.stored !== undefined ? [[t.node, t.stored] as const] : [])));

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
      return [vesselWaitIssue({ by, start, end, need })];
    });
}

/** @experimental */
export const isTransition = <T extends Pick<Task, "kind">>(
  task: T | undefined,
): task is T & { kind: "move" | "wash" } => task?.kind === "move" || task?.kind === "wash";

/** The station assigned when a transition was created.
 * @experimental
 */
export const taskStation = (task: Task): string | undefined => (isTransition(task) ? task.target : undefined);

/** A required place could be unbound in the saved plan even if it resolves now.
 * @experimental
 */
export function savedStation(task: Task | undefined, op: Op | undefined): string | undefined {
  if (task && op?.x.node.kind === "op" && op.x.node.place) return task.assignment?.station;
  return (task && taskStation(task)) ?? op?.station;
}

/** A timeline's tasks as the scheduler's `Placed`, with each stateful need bound as the task's resources say.
 * @experimental
 */
export function placedOf(
  ops: Map<string, Op>,
  timeline: Timeline,
  stateful: StatefulLanes,
  pools: Pools,
  replayNeeds?: ReadonlyMap<string, readonly Need[]>,
): Placed[] {
  const bound: Placed[] = [];
  return timeline.tasks.flatMap((t): Placed[] => {
    const op = ops.get(t.node);
    const wants = (op?.needs ?? []).map((w) => {
      const named = w.lanes.filter((l) => t.resources.includes(l));
      return { ...w, lanes: named.length ? named : w.lanes };
    });
    // A preheat takes the entire item, including all racks.
    const heat: Heat[] =
      t.kind === "preheat"
        ? Object.entries(taskSettings(t) ?? {}).flatMap(([r, state]): Heat[] => {
            const lane = [...stateful.keys()].find((l) => r === l || r.startsWith(`${l} `));
            if (!lane) return [];
            const item = itemOf(lane, [r]);
            if (resourceOf({ lane, item }, stateful) !== r) return [];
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
    let needs = replayNeeds?.get(t.node) ?? overbooked(bound, t.start, t.end, wants, pools);
    // A stale resource list can rule out the only spare a changed binding
    // leaves available. Preserve collisions with other tasks, but never force
    // one task to take more places than the kitchen has.
    if (op && wants.some((w) => w.batchItems) && needs.some((n) => n.units > n.capacity)) {
      needs = bindNeeds([], 0, 1, wants, pools) ?? bindNeeds([], 0, 1, op.needs, pools) ?? needs;
    }
    const own = {
      path: t.node,
      start: t.start,
      end: t.end,
      load: t.load,
      needs,
      heat,
      station: taskStation(t) ?? op?.station,
      ...(isTransition(t) && { action: { kind: t.kind, target: t.target, range: t.range } }),
      tethered: op?.tethered,
      raw: op?.raw,
    };
    bound.push(own);
    return [own, ...(op ? additionsOf(op, t.start, t.end) : [])];
  });
}
