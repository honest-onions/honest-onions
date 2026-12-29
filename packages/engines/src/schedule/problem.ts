import type { StorageEntry } from "@honestonions/recipe-schema";
import type { Expansion, Library } from "../core/index.ts";
import { windowsOf } from "./availability.ts";
import { additionsOf, lagOf } from "./interjections.ts";
import { cmpStr, must, rangeOf, type ScheduleOptions } from "./model.ts";
import {
  addCleanings,
  buildOps,
  freshnessMax,
  statefulLanes,
  storageFor,
  storageWork,
  summaryIssues,
} from "./operations.ts";
import { assignmentOf } from "./people.ts";
import { tryBuildGroups } from "./placement.ts";
import { moveTime, washTime } from "./stations.ts";
import { limitOfEntry } from "./storage.ts";
import { allowedWait } from "./validation.ts";

/** Resolve the inputs shared by placement and problem export.
 * @experimental
 */
export function prepareSchedule(exp: Expansion, lib: Library, opts: ScheduleOptions) {
  const issues: string[] = [];
  const stateful = statefulLanes(opts);
  const built = buildOps(exp, lib, opts, stateful, issues);
  issues.push(...built.serviceIssues, ...summaryIssues(built));
  return {
    mode: opts.mode ?? "jit",
    windows: windowsOf(opts.available),
    move: moveTime(opts.stations),
    wash: washTime(opts.stations),
    stateful,
    issues,
    serviceIssues: built.serviceIssues,
    ops: built.ops,
    pools: built.pools,
  };
}

// JSON would turn Infinity into null, losing the kitchen's explicit unlimited capacity.
const capacity = (n: number) => (n === Infinity ? "unlimited" : n);

/** Return the initial scheduling constraints as JSON-ready data, before placement or storage choices.
 * @experimental
 */
export function scheduleProblem(exp: Expansion, lib: Library, opts: ScheduleOptions = {}) {
  const { mode, windows, move, wash, stateful, issues, ops: raw, pools } = prepareSchedule(exp, lib, opts);
  if (opts.items?.size) issues.push("explicit item bindings require validation after placement");
  const ops = addCleanings(raw, opts, stateful);
  const forced = new Map<string, number>();
  const groups = tryBuildGroups(ops, forced, pools);
  const forcedWaitsAvailable = !("unplaced" in groups);
  if (!forcedWaitsAvailable) issues.push(`${groups.unplaced}: grouping found no placement, forced waits unavailable`);
  const resources = [...pools.capacity.keys()].sort(cmpStr).map((lane) => {
    const heat = stateful.get(lane);
    return {
      lane,
      capacity: capacity(must(pools.capacity, lane)),
      vessel: pools.vessels.has(lane),
      ...(heat && { items: heat.items.map(capacity), preheat: heat.preheat }),
    };
  });
  const transition = (node: string, entry: StorageEntry, which: "enter" | "exit") => {
    const step = storageWork(node, entry, which, opts.lexicon, issues);
    if (step) return { duration: step.dur, load: step.load, safe: step.safe, poll: step.poll };
  };
  const tasks = [...ops.keys()].sort(cmpStr).map((node) => {
    const op = must(ops, node);
    return {
      node,
      duration: op.dur,
      range: rangeOf(op.range),
      load: op.load,
      safe: op.safe,
      poll: op.poll,
      needs: op.needs,
      heat: op.heat,
      station: op.station,
      ...assignmentOf(op),
      ...(op.person ? { personWindows: op.person.windows } : {}),
      tethered: op.tethered,
      raw: op.raw,
      cleaning: op.action?.kind === "clean" ? true : undefined,
      additions: additionsOf(op, 0, op.dur).map((p) => ({ ...p.addition, load: p.load })),
      successors: op.succs.map((edge) => {
        const consumer = must(ops, edge.op);
        return {
          ...edge,
          lag: lagOf(edge, consumer, consumer.dur),
          allowedWait: forcedWaitsAvailable || edge.max === undefined ? allowedWait(node, edge, forced) : "unavailable",
          freshnessMax: freshnessMax(op, edge),
        };
      }),
      control: op.control,
      deadline: op.deadline,
      ahead: op.ahead,
      storage: storageFor(op.x, lib)?.map((entry) => ({
        condition: entry.condition,
        ...limitOfEntry(entry),
        enter: transition(node, entry, "enter"),
        exit: transition(node, entry, "exit"),
      })),
    };
  });
  return {
    root: exp.root,
    forcedWaitsAvailable,
    mode,
    windows,
    move,
    wash,
    cook: 100,
    resources,
    tasks,
    lexicon: opts.lexicon?.contentId,
    issues: [...exp.issues, ...(opts.equipment?.kitchen.issues ?? []), ...new Set(issues)],
    warnings: exp.warnings,
  };
}
