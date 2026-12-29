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
 * With an explicit owner for every task, replan can keep work that already
 * overlaps on the supplied timeline. Each person has their own attention
 * limit and everyone shares the equipment. Incomplete bindings, planned
 * transitions and potential walks or hand washes retain one cook lane.
 * Choosing people, finding new overlaps, searching individual calendars
 * and tracking equipment in transit remain follow-ups.
 *
 * Each run gives priority to short storage limits, long dependency chains or long equipment holds.
 * The node path breaks ties. Relaxed mode also looks for spare capacity.
 * The fewest hard violations win. The mode's goals break remaining ties.
 * The timeline reports any constraints it could not meet.
 * @experimental
 */
import { type Expansion, type Library } from "../core/index.ts";
import { fmt } from "./fmt.ts";
import { choosePlacement, prepareSchedule, timelineOps } from "./problem.ts";
import {
  type ScheduleOptions,
  type Task,
  type Timeline,
  type Placed,
  rangeOf,
  resourceOf,
  must,
  cmpStr,
} from "./model.ts";
import {
  tasksStored,
  storagePlan,
  storageTimingIssues,
  withStorageSteps,
  limitedBy,
  additionsByTask,
  imputedKeep,
  storedIn,
  storageSteps,
} from "./storage-plan.ts";
import { itemStateIssues } from "./item-states.ts";
import { pollTimes } from "./operations.ts";
import { buildGroups, preheats, movesFor, washesFor } from "./placement.ts";
import { assignmentOf, occupancyOf, sharedAssignment, serviceBindings, type People } from "./people.ts";
import { heldCleanings, storedBy, placedOf, measure, validate, incompleteWorkIssues } from "./validation.ts";

export { stationOf, type StationData } from "./stations.ts";
export { personFor, type People, type Person } from "./people.ts";
export { itemStateIssues, type ItemBindings, type ItemFact, type ItemUse } from "./item-states.ts";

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
export { progressOf } from "./progress.ts";
export { replan, startPrerequisites } from "./replan.ts";

/** @experimental */
export function schedule(exp: Expansion, lib: Library, opts: ScheduleOptions = {}): Timeline {
  const prepared = prepareSchedule(exp, lib, opts);
  const { mode, windows, issues, stateful, move, wash } = prepared;
  const { ops, best, search, cleaningVariant } = choosePlacement(prepared, lib, opts);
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
  const actionOf = (p: Placed) => {
    if (p.action) return p.action;
    const op = must(placedOps, p.path);
    return { range: rangeOf(op.range), ...(op.action ?? { kind: "step" as const }) };
  };
  const tasks = all
    .filter((p) => !p.addition)
    .map((p): Task => {
      // A placed storage step isn't a step of the recipe: it has no op of its own in `ops`.
      const own = p.action ? undefined : ops.get(p.path);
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
        ...actionOf(p),
        ...(heat.length ? { settings: Object.fromEntries(heat) } : {}),
        ...(own?.defaulted ? { defaulted: true as const } : {}),
        ...(keep !== undefined ? { imputedKeep: keep } : {}),
        ...(stored !== undefined ? { stored } : {}),
        ...(checks !== undefined ? { polls: checks } : {}),
        ...(added.has(p.path) ? { additions: must(added, p.path) } : {}),
      };
    })
    .sort((a, b) => a.start - b.start || a.end - b.end || cmpStr(a.node, b.node));
  const chosen = storedBy(tasks);
  const fresh = chosen.size ? measure(limitedBy(ops, chosen, lib), placed) : goals;
  return {
    mode,
    tasks,
    goals: { ...goals, F: fresh.F },
    issues: [...new Set([...issues, ...itemStateIssues(tasks, opts.items, opts.equipment)])],
    ...(placedOps === ops && fallback.steps.length ? { appendedStorage: true as const } : {}),
    ...(cleaningVariant && { cleaningVariant }),
    ...(opts.lexicon !== undefined ? { lexicon: opts.lexicon.contentId } : {}),
  };
}

/**
 * Checks a timeline (e.g. one shifted or edited by hand) against the hard constraints.
 * A supplied people map supersedes the service-only roster. Missing assignments
 * are issues and do not prevent checking the kitchen or the other owners.
 * @experimental
 */
export function validateTimeline(
  exp: Expansion,
  lib: Library,
  timeline: Timeline,
  opts: ScheduleOptions & { readonly people?: People } = {},
): string[] {
  const {
    prepared,
    kept,
    ops: all,
    missing,
    missingCleanings,
  } = timelineOps(exp, lib, timeline, serviceBindings(opts));
  const { stateful, pools, windows } = prepared;
  // A deleted cleaning must not prevent checking unrelated deadlines and constraints.
  const ops = missingCleanings.length ? heldCleanings(all, timeline) : all;
  const owners = opts.people && occupancyOf(ops, timeline, opts.people);
  const issues = [...new Set([...prepared.serviceIssues, ...(owners?.issues ?? [])])];
  for (const task of timeline.tasks) {
    const { node, assignment } = task;
    // Ordinary tasks on a proposed schedule may have only the external roster.
    // When replan has projected a name, check it against that roster as well.
    const expected = sharedAssignment(ops.get(node), task, assignment?.person ? opts.people : undefined).assignment;
    // A new conflict is reported by validate. A cleared conflict leaves a stale label.
    if (
      assignment?.person !== expected?.person ||
      assignment?.station !== expected?.station ||
      (assignment?.unavailable && !expected?.unavailable)
    )
      issues.push(`${node}: service assignment differs from this Cook's bindings`);
  }
  issues.push(...missingCleanings);
  const forced = new Map<string, number>();
  const placed = placedOf(ops, timeline, stateful, pools);
  issues.push(...itemStateIssues(timeline.tasks, opts.items, opts.equipment, placed));
  if (missing.length) return [...issues, ...missing, ...incompleteWorkIssues(ops, placed, windows, owners?.occupancy)];
  buildGroups(ops, forced, pools);
  return [
    ...issues,
    ...validate(ops, placed, forced, stateful, windows, owners?.occupancy),
    ...storageTimingIssues(kept, ops, timeline.tasks, lib),
  ];
}
