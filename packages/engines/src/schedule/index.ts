/**
 * The scheduler works back from serving time. It measures time in seconds.
 * Zero is the serving deadline. Negative times come before serving.
 *
 * Each operation needs time, equipment and a share of the cook's attention.
 * One cook supplies 100 percent. Active work takes all of it. Passive work takes none.
 * Intermittent work uses the time per check and the interval between checks.
 * The scheduler reports missing polling data. A lexicon can supply defaults.
 *
 * Inputs and ordering constraints set the latest finish for each operation.
 * An interjection needs its input at the time of the addition.
 * A control can align starts or finishes. Data dependencies take priority.
 * Operations with no wait between them move as one group.
 * The scheduler first tries the storage limit for food as made.
 * It also tries longer storage when the first plan breaks a constraint.
 *
 * Ordinary equipment is occupied during use. Vessels can hold food between uses.
 * An oven can share space among steps at the same temperature.
 * Each temperature change needs time to heat an empty oven.
 * Active work must fit inside a window when the cook is present.
 * Only work safe to leave unattended can span a gap between windows.
 *
 * Service bindings apply to selected operations only. The Cook maps a place
 * to a station and may name a performer by expanded path. A required role
 * needs a named person who has that role. Missing bindings are issues.
 * Supply the same options when replanning or validating the result.
 *
 * Handoffs retain one cook lane and the usual station moves. A move reserves
 * walking time where the station rules allow it. It does not track who carries
 * a particular item. Choosing people, finding parallel work and tracking
 * equipment in transit remain follow-ups. A named person's availability
 * is checked against placement, without searching their individual calendar.
 *
 * Each run gives priority to short storage limits, long dependency chains or long equipment holds.
 * The node path breaks ties. Relaxed mode also looks for spare capacity.
 * The fewest hard violations win. The mode's goals break remaining ties.
 * The timeline reports any constraints it could not meet.
 * @experimental
 */
import { type Expansion, type Library } from "../core/index.ts";
import { fmt } from "./fmt.ts";
import { prepareSchedule } from "./problem.ts";
import { limitOfEntry } from "./storage.ts";
import {
  type Mode,
  type Window,
  type ScheduleOptions,
  type Task,
  type Goals,
  type Timeline,
  type Pools,
  type StatefulLanes,
  type Op,
  type Placed,
  rangeOf,
  resourceOf,
  compareGoals,
  must,
  cmpStr,
} from "./model.ts";
import {
  tasksStored,
  storagePlan,
  storageTimingIssues,
  withStorageSteps,
  heldStorageSteps,
  keptAhead,
  wholeAhead,
  additionsByTask,
  imputedKeep,
  storedIn,
  storageSteps,
} from "./storage-plan.ts";
import { pollTimes, addCleanings, storageFor } from "./operations.ts";
import { buildGroups, place, preheats, movesFor, washesFor } from "./placement.ts";
import { assignmentOf, occupancyOf, type People } from "./people.ts";
import { heldCleanings, storedBy, placedOf, measure, validate, vesselProblems } from "./validation.ts";

export { stationOf, type StationData } from "./stations.ts";
export type { People } from "./people.ts";

export { fmt, setting } from "./fmt.ts";
export { clock, renderTimeline } from "./text.ts";
export { combineCooks, type PlannedCook } from "./cooks.ts";
export { stationDataOf } from "./stations.ts";
export { estimateStepTime } from "./step-time.ts";
export {
  type Mode,
  type Window,
  type PollingLexicon,
  type ScheduleOptions,
  type Task,
  type Addition,
  type Goals,
  type Timeline,
  type Progress,
  compareGoals,
} from "./model.ts";
export { type CriticalPath, criticalPath } from "./operations.ts";
export { scheduleProblem } from "./problem.ts";
export { replan } from "./replan.ts";

/** Pick the variant with the fewest broken constraints, including its inferred cleanings. */
function choosePlacement(prepared: ReturnType<typeof prepareSchedule>, lib: Library, opts: ScheduleOptions) {
  const { mode, windows, stateful, pools, move, wash, ops: initial } = prepared;
  const search = (ops: Map<string, Op>) => searchPlacements(ops, pools, mode, windows, stateful, move, wash);
  // Each variant of the ops gets its cleaning steps (#348) before it is placed.
  const cleaned = (o: Map<string, Op>) => addCleanings(o, opts, stateful);
  let raw = initial;
  let ops = cleaned(raw);
  let best = search(ops);
  const ahead = new Set([...raw.keys()].filter((p) => must(raw, p).ahead !== undefined));
  if (best.broken > 0 && ahead.size) {
    const keptRaw = keptAhead(raw, ahead);
    const kept = cleaned(keptRaw);
    const other = search(kept);
    if (other.broken < best.broken) [raw, ops, best] = [keptRaw, kept, other];
  }
  // Still broken: a recipe too long for the last window is made whole early and its output stored, not split (#388).
  if (best.broken > 0) {
    const stored = new Set([...raw.keys()].filter((p) => storageFor(must(raw, p).x, lib)?.some((e) => e.condition)));
    const wholeRaw = stored.size ? wholeAhead(raw, stored) : undefined;
    const whole = wholeRaw && cleaned(wholeRaw);
    const third = whole && search(whole);
    if (whole && third && third.broken < best.broken) [ops, best] = [whole, third];
  }
  return { ops, best, search };
}

/** @experimental */
export function schedule(exp: Expansion, lib: Library, opts: ScheduleOptions = {}): Timeline {
  const prepared = prepareSchedule(exp, lib, opts);
  const { mode, windows, issues, stateful, move, wash } = prepared;
  const { ops, best, search } = choosePlacement(prepared, lib, opts);
  const withTransitions = (steps: readonly Placed[]) => {
    const moves = movesFor(steps, move, windows);
    const washes = washesFor([...steps, ...moves], wash, move, windows);
    return [...steps, ...preheats(steps, stateful), ...moves, ...washes];
  };
  let { goals, forced } = best;
  let placed = withTransitions(best.placed);
  // `placedOps` is what `placed` was placed from: `ops`, plus the storage steps once they are placed too.
  let placedOps = ops;
  const planFor = (steps: readonly Placed[]) =>
    storagePlan(tasksStored(ops, steps, lib), ops, new Map(steps.map((p) => [p.path, p])), lib);
  const plan = planFor(placed);
  const fallback = storageSteps(plan, ops, placed, lib, windows, opts.lexicon);
  const withFallback = [...placed, ...fallback.steps];
  // One edge cannot route its early additions through the producer and its later ones
  // through the exit. Keep the first placement and append the exit at the stored draw.
  if (plan.size && ![...plan.values()].some((p) => p.before !== undefined && p.direct.has(p.before))) {
    const chosen = new Map([...plan].map(([path, p]) => [path, p.condition]));
    const stepIssues: string[] = [];
    const stepped = withStorageSteps(limitedBy(ops, chosen, lib), plan, lib, opts.lexicon, stepIssues);
    const tried = search(stepped);
    const all = withTransitions(tried.placed);
    // Replaying the second placement must recover the same storage dependencies.
    const replay = planFor(all);
    const holds =
      replay.size === plan.size &&
      [...plan].every(([path, p]) => {
        const next = replay.get(path);
        return (
          next?.condition === p.condition &&
          next.before === p.before &&
          next.serveDirect === p.serveDirect &&
          next.direct.size === p.direct.size &&
          [...p.direct].every((draw) => next.direct.has(draw))
        );
      });
    // What appending the steps to the first placement would report.
    const before = validate(ops, withFallback, forced, stateful, windows).length + fallback.windowIssues.length;
    if (holds && validate(stepped, all, tried.forced, stateful, windows).length <= before) {
      issues.push(...stepIssues);
      [goals, forced, placed, placedOps] = [tried.goals, tried.forced, all, stepped];
    }
  }
  issues.push(...validate(placedOps, placedOps === ops ? withFallback : placed, forced, stateful, windows));
  const windowStart = windows[0]?.[0];
  const loaded = placed.filter((p) => p.load > 0 && p.end > p.start);
  const added = additionsByTask(placed);
  if (windowStart !== undefined && loaded.length) {
    const first = Math.min(...loaded.map((p) => p.start));
    if (first < windowStart)
      issues.push(
        `doesn't fit the window: the first hands-on step starts ${fmt(-first)} before serving; the window opens ${fmt(-windowStart)} before`,
      );
  }
  const all = placed.map((p) => ({ ...p, poll: placedOps.get(p.path)?.poll }));
  if (placedOps === ops) {
    issues.push(...fallback.issues, ...fallback.windowIssues);
    all.push(...fallback.steps);
  }
  const polls = pollTimes(all);
  const tasks = all
    .filter((p) => !p.addition)
    .map((p): Task => {
      const range = p.inferred?.range ?? rangeOf(placedOps.get(p.path)!.range);
      // A placed storage step isn't a step of the recipe: it has no op of its own in `ops`.
      const own = p.inferred ? undefined : ops.get(p.path);
      const heat = p.heat.map((h) => [resourceOf(h, stateful), h.state] as const);
      const lanes = [
        ...(p.load > 0 ? ["cook"] : []),
        ...new Set([...p.needs.map((n) => n.lane), ...heat.map(([r]) => r)]),
      ];
      const keep = own ? imputedKeep(own, ops, placed) : undefined;
      const stored = own ? storedIn(own, ops, placed, lib, issues) : undefined;
      const checks = polls.get(p.path);
      return {
        node: p.path,
        ...assignmentOf(own, p),
        start: p.start,
        end: p.end,
        load: p.load,
        resources: lanes,
        range,
        ...(heat.length ? { settings: Object.fromEntries(heat) } : {}),
        ...(!own || own.cleaning ? { inferred: true as const } : {}),
        ...(own?.defaulted ? { defaulted: true as const } : {}),
        ...(keep !== undefined ? { imputedKeep: keep } : {}),
        ...(stored !== undefined ? { stored } : {}),
        ...(checks !== undefined ? { polls: checks } : {}),
        ...(added.has(p.path) ? { additions: must(added, p.path) } : {}),
      };
    })
    .sort((a, b) => a.start - b.start || a.end - b.end || cmpStr(a.node, b.node));
  const chosen = new Map(tasks.flatMap((t) => (t.stored === undefined ? [] : [[t.node, t.stored] as const])));
  const fresh = chosen.size ? measure(limitedBy(ops, chosen, lib), placed) : goals;
  return {
    mode,
    tasks,
    goals: { ...goals, F: fresh.F },
    issues: [...new Set(issues)],
    ...(placedOps === ops && fallback.steps.length ? { appendedStorage: true as const } : {}),
    ...(opts.lexicon !== undefined ? { lexicon: opts.lexicon.contentId } : {}),
  };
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

  const bindings = opts.people ? { ...opts, service: { ...opts.service, people: opts.people } } : opts;
  const prepared = prepareSchedule(exp, lib, { ...bindings, mode: timeline.mode });
  const { stateful, pools, windows } = prepared;
  const cleaned = addCleanings(keptAhead(prepared.ops, storedBy(timeline)), opts, stateful);
  const kept = heldCleanings(cleaned, timeline);
  const issues = [...prepared.serviceIssues];
  for (const task of timeline.tasks) {
    const { node, assignment } = task;
    const expected = assignmentOf(prepared.ops.get(node), task).assignment;
    // A new conflict is reported by validate. A cleared conflict leaves a stale label.
    if (
      assignment?.person !== expected?.person ||
      assignment?.station !== expected?.station ||
      (assignment?.unavailable && !expected?.unavailable)
    )
      issues.push(`${node}: service assignment differs from this Cook's bindings`);
  }
  // Making a sub-recipe whole ahead can add or remove a cleaning (#388). Storage flags
  // alone cannot reconstruct that grouping. Replay only to find the expected cleanings,
  // checking every other constraint at the supplied times.
  if (
    opts.equipment &&
    (kept.size !== cleaned.size ||
      [...prepared.ops.values()].some(
        (op) => op.ahead !== undefined || storageFor(op.x, lib)?.some((entry) => entry.condition),
      ))
  ) {
    const held = new Set(timeline.tasks.map((t) => t.node));
    for (const [node, op] of choosePlacement(prepared, lib, opts).ops)
      if (op.cleaning && !held.has(node)) issues.push(`${node}: missing cleaning step`);
  }
  const ops = heldStorageSteps(kept, timeline, lib, opts.lexicon);
  const forced = new Map<string, number>();
  buildGroups(ops, forced, pools);
  return [
    ...issues,
    ...validate(ops, placedOf(ops, timeline, stateful, pools), forced, stateful, windows, occupancy),
    ...storageTimingIssues(kept, timeline.tasks, lib),
  ];
}

/** The best timeline every priority rule finds for these ops: the fewest broken constraints, then the mode's goals. */
function searchPlacements(
  ops: Map<string, Op>,
  pools: Pools,
  mode: Mode,
  windows: readonly Window[],
  stateful: StatefulLanes,
  move: number,
  wash: number,
) {
  const forced = new Map<string, number>();
  const groups = buildGroups(ops, forced, pools);
  // A timeline that keeps its storage limits and resources beats one that doesn't; then the mode's goals decide.
  let best: { placed: Placed[]; goals: Goals; broken: number; keep: boolean; waits: boolean } | undefined;
  for (const keep of [false, true]) {
    // Keeping vessels free only matters when the plain placement left a wait in one that another step needs.
    if (keep && !best?.waits) break;
    for (const rule of ["perishable", "critical", "heat"] as const) {
      const placed = place(ops, groups, rule, mode, windows, stateful, pools, keep, move, wash);
      const moves = movesFor(placed, move, windows);
      const washes = washesFor([...placed, ...moves], wash, move, windows);
      const goals = measure(ops, [...placed, ...moves, ...washes]);
      const all = [...placed, ...preheats(placed, stateful), ...moves, ...washes];
      const broken = validate(ops, all, forced, stateful, windows).length;
      const waits = vesselProblems(ops, all, new Map(all.map((p) => [p.path, p]))).length > 0;
      // A run that keeps vessels free replaces a plain one only by breaking less.
      const tied = broken === best?.broken && keep === best.keep;
      if (!best || broken < best.broken || (tied && compareGoals(mode, goals, best.goals) < 0))
        best = { placed, goals, broken, keep, waits };
    }
  }
  if (!best) throw new Error("schedule: no placement rule ran");
  return { ...best, forced };
}

/** The ops with each output in `chosen` limited by the condition it was stored in, not the longest one listed (#374). */
function limitedBy(ops: ReadonlyMap<string, Op>, chosen: ReadonlyMap<string, string>, lib: Library): Map<string, Op> {
  const maxOf = (path: string): number | undefined => {
    const condition = chosen.get(path);
    const op = ops.get(path);
    const entry =
      condition === undefined || !op ? undefined : storageFor(op.x, lib)?.find((e) => e.condition === condition);
    return entry ? limitOfEntry(entry).max : undefined;
  };
  return new Map(
    [...ops].map(([path, op]): [string, Op] => {
      const mine = maxOf(path);
      if (mine === undefined) return [path, op];
      return [
        path,
        {
          ...op,
          succs: op.succs.map((e) => ({ ...e, max: mine })),
          ...(op.deadline ? { deadline: { ...op.deadline, max: mine } } : {}),
        },
      ];
    }),
  );
}
