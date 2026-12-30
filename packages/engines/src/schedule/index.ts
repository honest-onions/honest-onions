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
import { placeSchedule, prepareSchedule, timelineOps } from "./problem.ts";
import {
  type Placed,
  type ScheduleOptions,
  type Task,
  type Timeline,
  rangeOf,
  resourceOf,
  resourcesOf,
  must,
  cmpStr,
} from "./model.ts";
import { storageTimingIssues, limitedBy, additionsByTask, imputedKeep, storedIn } from "./storage-plan.ts";
import { scheduledItemIssues } from "./batch-items.ts";
import { pollTimes } from "./operations.ts";
import { buildGroups } from "./placement.ts";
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
  const { mode, windows, issues, stateful } = prepared;
  const {
    ops,
    placed,
    placedOps,
    goals,
    forced,
    cleaningVariant,
    fallback,
    withFallback,
    issues: stepIssues,
  } = placeSchedule(prepared, lib, opts);
  issues.push(...stepIssues);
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
      const keep = own ? imputedKeep(own, ops, placed) : undefined;
      const stored = own ? storedIn(own, ops, placed, lib, issues) : undefined;
      const checks = polls.get(p.path);
      return {
        node: p.path,
        ...assignmentOf(own, p),
        start: p.start,
        end: p.end,
        load: p.load,
        resources: resourcesOf(p, stateful),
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
    issues: [...new Set([...issues, ...scheduledItemIssues(ops, tasks, opts, all)])],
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
    replayNeeds,
  } = timelineOps(exp, lib, timeline, serviceBindings(opts));
  const { stateful, pools, windows } = prepared;
  // A deleted cleaning must not prevent checking unrelated deadlines and constraints.
  const ops = missingCleanings.length ? heldCleanings(all, timeline) : all;
  const owners = opts.people && occupancyOf(ops, timeline, opts.people);
  const issues = [...new Set([...prepared.serviceIssues, ...prepared.batchIssues, ...(owners?.issues ?? [])])];
  const placed = placedOf(ops, timeline, stateful, pools, replayNeeds);
  const batchLanes = new Map(
    placed.filter((p) => p.needs.some((n) => n.batchItems)).map((p) => [p.path, resourcesOf(p, stateful)]),
  );
  for (const task of timeline.tasks) {
    const { node, assignment } = task;
    const lanes = batchLanes.get(node);
    if (lanes && (lanes.length !== task.resources.length || lanes.some((lane) => !task.resources.includes(lane))))
      issues.push(`${node}: batch equipment differs from this Cook's bindings`);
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
  issues.push(...scheduledItemIssues(ops, timeline.tasks, opts, placed));
  if (missing.length) return [...issues, ...missing, ...incompleteWorkIssues(ops, placed, windows, owners?.occupancy)];
  buildGroups(ops, forced, pools);
  issues.push(
    ...validate(ops, placed, forced, stateful, windows, owners?.occupancy),
    ...storageTimingIssues(kept, ops, timeline.tasks, lib),
  );
  // An explicit use and the pooled lane can both identify the same vessel wait.
  return batchLanes.size ? [...new Set(issues)] : issues;
}
