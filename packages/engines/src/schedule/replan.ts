import { type Expansion, type Library } from "../core/index.ts";
import { fmt } from "./fmt.ts";
import { timelineOps } from "./problem.ts";
import {
  type ScheduleOptions,
  type Task,
  type Timeline,
  type Window,
  type Progress,
  type StatefulLanes,
  type Op,
  type Placed,
  resourceOf,
  resourcesOf,
  unusedTaskId,
  must,
  cmpStr,
} from "./model.ts";
import { scheduledItemIssues } from "./batch-items.ts";
import { lagOf, additionsOf } from "./interjections.ts";
import { limitedBy, additionsByTask, storagePlan, storageTimingIssues } from "./storage-plan.ts";
import { inferredWindowProblems, opWindowProblems } from "./availability.ts";
import { occupancyOf, sharedAssignment, serviceBindings, type Occupancy, type People } from "./people.ts";
import {
  buildGroups,
  stepOfTask,
  type GapTask,
  gapNeeded,
  closeAtStations,
  blockingResource,
  holdsOf,
  type Slice,
  slicesOf,
  byHeatStart,
  heatRuns,
  itemProblems,
  lastWalk,
  moveOrigin,
  movesFor,
  washesFor,
} from "./placement.ts";
import {
  measure,
  validate,
  isTransition,
  savedStation,
  placedOf,
  incompleteWorkIssues,
  retainedIssues,
} from "./validation.ts";

// Moves and washes sit between hands-on tasks on the shared cook lane.
// A wash can lead directly to a move. Passive work in the gap is unrelated.
function transitionPredecessors(timeline: Timeline): Map<string, string> {
  const transitions = new Map<string, string>();
  let previous: Task | undefined;
  for (const task of timeline.tasks) {
    if (task.load === 0 || task.end < task.start || (task.end === task.start && !isTransition(task))) continue;
    if (previous && (isTransition(previous) || isTransition(task))) {
      transitions.set(task.node, previous.node);
    }
    if (!previous || task.end >= previous.end) previous = task;
  }
  return transitions;
}

// A recorded arrival covers travel from earlier work, even if another cook
// was still finishing it. Any hand-washing requirement still applies.
function remainingMove(walk: Placed | undefined, earlier: GapTask, later: GapTask, move: number): number {
  return walk && earlier.start < walk.end && walk.station === later.station ? 0 : move;
}

/**
 * The predecessors that must finish before each task starts. Keep the IDs of
 * missing prerequisites so an incomplete timeline cannot mark their consumers ready.
 * A later addition or pipelined handoff need not hold up the start of the receiving task.
 * @experimental
 */
export function startPrerequisites(
  exp: Expansion,
  lib: Library,
  timeline: Timeline,
  opts: ScheduleOptions = {},
): ReadonlyMap<string, readonly string[]> {
  const { ops, prepared, events, collisions } = timelineOps(exp, lib, timeline, opts, "prerequisites");
  const { stateful, pools } = prepared;
  const placed = placedOf(ops, timeline, stateful, pools);
  const paths = new Map(placed.map((step) => [step.path, step]));
  const heat = heatWaits(placed, stateful);
  const transitions = transitionPredecessors(timeline);
  return new Map(
    timeline.tasks.map((task) => {
      const { node, start, end } = task;
      const op = ops.get(node);
      const required = op?.preds.filter((edge) => lagOf(edge, op, end - start).first === 0);
      const inputs = new Set(required?.map((edge) => edge.op));
      // A deleted producer took the selected condition with it. Its surviving
      // storage tasks still name the producer and must wait for that handoff.
      if (!op && task.kind === "storage") {
        const producer = collisions.get(task.source) ?? task.source;
        if (ops.has(producer) && !paths.has(producer)) {
          const enter = task.phase === "exit" ? events.get(task.source)?.enter : undefined;
          inputs.add(enter ?? producer);
        }
      }
      const handoff = transitions.get(node);
      if (handoff !== undefined) inputs.add(handoff);
      for (const wait of heat.get(node) ?? []) {
        const setter = earliestSetter(wait, paths);
        if (setter.at === "end") inputs.add(setter.op);
      }
      return [node, [...inputs]];
    }),
  );
}

/**
 * The timeline re-placed from `progress.now`. Done and running steps keep their times. Other steps,
 * including inferred preheats, keep their durations and start no earlier than now or their planned start.
 * Each waits for its inputs, the required state on each item and a free cook and equipment.
 * If required recipe, cleaning or storage tasks are missing, report them and refresh bindings at the original times.
 * Replanning reports steps outside the kitchen's availability windows and broken control edges in
 * `issues` without re-solving those constraints. With a people map, report missing
 * assignments and check each owner's availability and load, including recorded
 * moves and washes. Keep supplied overlaps between available owners unless
 * bindings are incomplete or a walk or hand wash may need the shared lane.
 * @experimental
 */
export function replan(
  exp: Expansion,
  lib: Library,
  timeline: Timeline,
  progress: Progress,
  options: ScheduleOptions & { readonly people?: People } = {},
): Timeline {
  const opts = serviceBindings(options);
  const { prepared, kept, ops, chosen, missing, missingCleanings, cleaningVariant, replayNeeds, events } = timelineOps(
    exp,
    lib,
    timeline,
    opts,
  );
  const { stateful, pools, windows, move, wash, serviceIssues } = prepared;
  const bound = placedOf(ops, timeline, stateful, pools, replayNeeds);
  const shapes = new Map(bound.map((p) => [p.path, p] as const));
  const assigned = ({ assignment: _previous, ...task }: Task): Task => {
    const shape = shapes.get(task.node);
    return {
      ...task,
      ...(shape?.needs.some((n) => n.batchItems) && { resources: resourcesOf(shape, stateful) }),
      ...sharedAssignment(ops.get(task.node), task, options.people),
    };
  };
  const roster = options.people && occupancyOf(ops, timeline, options.people);
  if (missing.length || missingCleanings.length) {
    const tasks = timeline.tasks.map(assigned);
    const retained = retainedIssues(ops, bound, timeline, opts, roster?.occupancy);
    const current = incompleteWorkIssues(ops, bound, windows, roster?.occupancy);
    const { cleaningVariant: _prior, ...saved } = timeline;
    return {
      ...saved,
      ...(cleaningVariant && { cleaningVariant }),
      tasks,
      issues: [
        ...new Set([
          ...retained,
          ...missingCleanings,
          ...missing,
          ...serviceIssues,
          ...prepared.batchIssues,
          ...(opts.batchBindings ? scheduledItemIssues(ops, tasks, opts, bound) : []),
          ...(roster?.issues ?? []),
          ...current,
        ]),
      ],
    };
  }
  const forced = new Map<string, number>();
  const groups = buildGroups(ops, forced, pools);
  const planned = new Map(timeline.tasks.map((t) => [t.node, t] as const));
  const parallel =
    roster &&
    !roster.issues.length &&
    !serviceIssues.length &&
    new Set(timeline.tasks.map((task) => roster.occupancy(task.node))).size > 1 &&
    !needsSharedLane(bound, move)
      ? roster.occupancy
      : undefined;
  const lanes = parallel && plannedLanes(ops, shapes, windows, parallel);
  const heatFor = (node: string) => (heat.get(node) ?? []).map((edge) => earliestSetter(edge, placed));
  const waitsFor = (node: string) => {
    const preds = ops.get(node)?.preds.filter((e) => planned.has(e.op)) ?? [];
    return [...preds, ...heatFor(node)];
  };
  let placed = new Map<string, Placed>();
  // Keep the original transition names and times for shared validation.
  const recorded = new Map<string, Placed>();
  const fix = (node: string, start: number, end: number) => {
    const shape = shapes.get(node);
    if (shape === undefined) return;
    if (isTransition(shape.action)) {
      if (options.people) recorded.set(node, { ...shape, start, end });
      return;
    }
    placed.set(node, { ...shape, start, end });
    const op = ops.get(node);
    for (const slice of op ? additionsOf(op, start, end) : []) placed.set(slice.path, slice);
  };
  for (const d of progress.done) fix(d.node, d.start, d.end);
  for (const r of progress.running) {
    const t = planned.get(r.node);
    // A running step keeps its start and lasts its planned length, unless `now` is already past that.
    if (t !== undefined && !placed.has(r.node) && !recorded.has(r.node))
      fix(r.node, r.start, Math.max(progress.now, r.start + (t.end - t.start)));
  }
  // Carry a recorded wash or walk's end through any pending transitions before
  // the next hands-on task. A new destination can require another walk.
  const afterTransition = new Map<string, number>();
  if (recorded.size) {
    for (const [node, prior] of transitionPredecessors(timeline)) {
      if (!isTransition(planned.get(prior))) continue;
      const end = recorded.get(prior)?.end ?? afterTransition.get(prior);
      if (end !== undefined) afterTransition.set(node, Math.max(progress.now, end));
    }
  }
  // In a pipeline the second step's last item waits for the first step's, so a late first step holds the second.
  for (const r of progress.running) {
    const t = planned.get(r.node);
    const at = placed.get(r.node);
    for (const edge of ops.get(r.node)?.preds ?? []) {
      const from = placed.get(edge.op);
      if (edge.pipelined === undefined || t === undefined || at === undefined || from === undefined) continue;
      fix(r.node, at.start, Math.max(at.end, from.end + (t.end - t.start) - edge.pipelined));
    }
  }
  let heat = new Map<string, HeatWait[]>();
  const gapTask = (t: Task): GapTask => {
    const op = ops.get(t.node);
    return {
      path: t.node,
      start: t.start,
      end: t.end,
      load: t.load,
      // Only the old binding can establish a no-wait exception in the original plan.
      station: savedStation(t, op),
      raw: op?.raw,
    };
  };
  const earliest = (t: Task, from: number, reservations: Placed[] = []) => {
    const dur = t.end - t.start;
    const op = ops.get(t.node);
    const ready = afterTransition.get(t.node);
    const after = Math.max(
      from,
      t.start,
      ready ?? -Infinity,
      ...waitsFor(t.node).flatMap((edge) => {
        const at = placed.get(edge.op);
        if (at === undefined) return [];
        if ("at" in edge) return [at[edge.at]];
        return [at.end - (op ? lagOf(edge, op, dur).first : 0)];
      }),
    );
    // Keep no-wait groups and control edges close. A walk already taken to
    // the saved destination can also explain a short gap in a shared plan.
    const target = gapTask(t);
    const prior = recorded.size && move > 0 ? lastWalk(bound, target.station, t.start) : undefined;
    const walk = prior && recorded.has(prior.path) ? prior : undefined;
    // A shared Cook can rebind two steps that originally used the same station.
    // Preserve their no-wait group even when the saved gap required no travel.
    const group = options.people && groups.find((g) => g.offsets.has(t.node));
    const close = new Set(group?.offsets.keys());
    for (const task of timeline.tasks) {
      const step = gapTask(task);
      if (closeAtStations(step, target, remainingMove(walk, step, target, move), wash)) close.add(task.node);
    }
    // A running fallback step can overlap work in the original plan. Preserve that
    // overlap only at the planned times. A late start or overrun still occupies the cook.
    // A walk or wash in progress still occupies the shared lane.
    const taken = [...placed.values(), ...recorded.values(), ...reservations];
    const busy =
      timeline.appendedStorage && after === t.start
        ? taken.filter((p) => {
            if (ops.get(p.path)?.appendedTo === undefined || p.end <= t.start || t.end <= p.start) return true;
            const original = must(planned, p.path);
            return p.start !== original.start || p.end !== original.end;
          })
        : taken;
    const shape = must(shapes, t.node);
    const available = (at: number) => firstFree(busy, at, dur, shape, op, stateful, move, wash, close, lanes);
    const start = available(after);
    // Decide from the actual gap and current stations, just as movesFor will.
    if (recorded.size && move > 0 && shape.load > 0) {
      const origin = moveOrigin(busy, shape.station, start, close);
      if (origin && (ready !== undefined || origin.recordedWalk)) {
        const arrival = Math.max(ready ?? progress.now, origin.end) + move;
        if (start < arrival) return available(arrival);
      }
    }
    return start;
  };
  // A shared-rack bake may need an ingredient that depends on a step inside
  // that same bake. Replay the pending work when a delayed ingredient moves
  // the actual setter past our initial estimate. Never move fixed progress.
  const fixed = new Map(placed);
  const remaining = timeline.tasks
    .filter((t) => !fixed.has(t.node) && !isTransition(t) && ops.get(t.node)?.appendedTo === undefined)
    .sort((a, b) => a.start - b.start || cmpStr(a.node, b.node));

  const appendStorage = () => {
    if (!timeline.appendedStorage) return;
    // The direct portion does not wait for storage. Follow the producer and
    // the first stored draw at their new times, respecting any fixed progress.
    for (const [source, { exitAt }] of storagePlan(timeline.tasks, kept, placed, lib)) {
      const phases = events.get(source);
      if (!phases) continue;
      let ready = must(placed, source).end;
      for (const node of [phases.enter, phases.exit]) {
        if (node === undefined || ops.get(node)?.appendedTo === undefined) continue;
        if (!fixed.has(node)) {
          const t = must(planned, node);
          const duration = t.end - t.start;
          const target = node === phases.exit && Number.isFinite(exitAt) ? exitAt - duration : ready;
          const start = Math.max(progress.now, t.start, ready, target);
          fix(node, start, start + duration);
        }
        ready = must(placed, node).end;
      }
    }
  };
  const placePending = (): boolean => {
    const floors = new Map<string, number>();
    let first: Map<string, Placed> | undefined;

    for (let pass = 0; pass <= remaining.length; pass++) {
      placed = new Map(fixed);
      const pending = [...remaining];
      const reserved = new Map<string, Placed>();

      while (pending.length) {
        const t =
          pending.find((x) => waitsFor(x.node).every((e) => placed.has(e.op))) ??
          pending.find((x) => waitsFor(x.node).every((e) => placed.has(e.op) || ("at" in e && e.at === "start")));
        if (!t) return false;

        const setters = heatFor(t.node).filter((e) => !placed.has(e.op));
        // Place the interjected food around the baking dish itself. Two
        // toppings cannot both take the last rack, even on the first pass.
        const reservations = setters.map(({ op }) => {
          const held = reserved.get(op);
          if (held) return held;
          const base = must(planned, op);
          const start = earliest(base, Math.max(progress.now, floors.get(op) ?? -Infinity));
          const slot = { ...must(shapes, op), start, end: start + base.end - base.start };
          reserved.set(op, slot);
          return slot;
        });
        const from = Math.max(progress.now, ...reservations.map((r) => r.start));
        const start = earliest(t, from, reservations);
        fix(t.node, start, start + (t.end - t.start));
        pending.splice(pending.indexOf(t), 1);
      }

      appendStorage();
      first ??= placed;
      let changed = false;
      for (const t of remaining) {
        const own = must(placed, t.node);
        for (const e of heatFor(t.node)) {
          if (e.at !== "start") continue;
          const setter = must(placed, e.op);
          if (own.start >= setter.start) continue;
          floors.set(e.op, Math.max(floors.get(e.op) ?? -Infinity, setter.start));
          changed = true;
        }
      }
      if (!changed) return true;
    }

    // An infeasible cycle must not cause unbounded postponement.
    placed = first ?? placed;
    return true;
  };
  const heatProblems = () => {
    const work = [...placed.values()];
    const issues = new Set<string>();
    for (const [lane, { items }] of stateful)
      items.forEach((holds, item) => {
        for (const issue of itemProblems(
          slicesOf(work, lane, item),
          holds,
          resourceOf({ lane, item }, stateful),
          "validate",
        ))
          issues.add(issue);
      });
    return issues;
  };
  // First try ordinary ingredient and capacity constraints. Extra waits
  // can postpone interjections behind a later setter on a shared rack.
  if (!placePending()) throw new Error("replan: the timeline's steps don't come in order");
  let conflicts = heatProblems();
  const attempt = (waits: Map<string, HeatWait[]>) => {
    const original = placed;
    heat = waits;
    if (!placePending()) {
      placed = original;
      return;
    }
    // A temperature repair must not miss an interjection into a running
    // dish or introduce another new constraint violation. Serving can slip.
    const problems = (work: Map<string, Placed>) =>
      new Set(
        validate(ops, [...work.values()], forced, stateful, windows, parallel).filter(
          (issue) => !issue.endsWith(": ends after serving"),
        ),
      );
    const previous = problems(original);
    const retry = heatProblems();
    if (
      [...problems(placed)].some((issue) => !previous.has(issue)) ||
      (!conflicts.size && reversed()) ||
      (retry.size > 0 && retry.size >= conflicts.size) ||
      [...retry].some((issue) => !conflicts.has(issue))
    )
      placed = original;
    else conflicts = retry;
  };
  // Preserve the order of pending temperature changes. Completed runs
  // belong to the cook's history and must not drag future setters forward.
  const reversed = () =>
    [...stateful].some(([lane, { items }]) =>
      items.some((_, item) => {
        const plan = slicesOf(bound, lane, item)
          .filter((s) => !fixed.has(s.path))
          .sort(byHeatStart);
        return plan.some((s, i) =>
          plan.slice(0, i).some((p) => p.state !== s.state && must(placed, p.path).start > must(placed, s.path).start),
        );
      }),
    );
  if (conflicts.size) attempt(heatWaits(bound, stateful, fixed));
  else if (reversed()) {
    // Keep consecutive pending runs adjacent even if the cook completed
    // an intervening run early. Wait for the new setter before loading
    // another rack, including when the cook is busy as the oven frees up.
    attempt(
      heatWaits(
        bound.filter((p) => !fixed.has(p.path)),
        stateful,
      ),
    );
  }
  if (conflicts.size && fixed.size) {
    attempt(heatWaits(bound, stateful, fixed, true));
    // A pinned setter can otherwise pull an unfinished bake before its
    // own ingredient. Retry the pending runs in the recipe's order.
    if (conflicts.size)
      attempt(
        heatWaits(
          bound.filter((p) => !fixed.has(p.path)),
          stateful,
        ),
      );
  }
  if (conflicts.size) {
    const original = placed;
    heat = new Map();
    // Rebind consumers of stale heat to a matching unfinished setter.
    for (const [lane, { items }] of stateful)
      items.forEach((holds, item) => {
        const work = slicesOf([...original.values()], lane, item);
        for (const run of heatRuns(work)) {
          if (run[0].sets) continue;
          for (const s of run)
            if (!s.sets && !fixed.has(s.path)) {
              // A setter downstream of this bake cannot preheat for it.
              const seen = new Set<string>();
              const downstream = (node: string): boolean => {
                if (node === s.path) return true;
                if (seen.has(node) || fixed.has(node)) return false;
                seen.add(node);
                return ops.get(node)?.preds.some((e) => downstream(e.op)) ?? false;
              };
              const setter = work.find(
                (x) => x.sets && x.state === s.state && !fixed.has(x.path) && !downstream(x.path),
              );
              if (!setter) continue;
              const waits = heat.get(s.path) ?? [];
              waits.push({ op: setter.path, at: setter.units === holds ? "end" : "start" });
              heat.set(s.path, waits);
            }
        }
      });
    attempt(heat);
  }
  const steps = [
    ...timeline.tasks.flatMap((t) => {
      const p = placed.get(t.node);
      return p === undefined ? [] : [p];
    }),
    ...[...placed.values()].filter((p) => p.addition),
  ];
  const recipe = timeline.appendedStorage ? steps.filter((p) => ops.get(p.path)?.appendedTo === undefined) : steps;
  const occupied = [...recipe, ...recorded.values()];
  const moves = movesFor(occupied, move, windows).filter((m) => m.start >= progress.now);
  const washes = washesFor([...occupied, ...moves], wash, move, windows).filter((w) => w.start >= progress.now);
  const seen = new Set([...progress.done, ...progress.running].map((p) => p.node));
  // A move or wash the cook has already started isn't added again.
  const transitions = [
    ...recorded.values(),
    ...plannedNames([...moves, ...washes], recipe, timeline, recorded).filter((p) => !seen.has(p.path)),
  ];
  const all = [...steps, ...transitions];
  const added = additionsByTask(all);
  const ends = new Map(all.map((p) => [p.path, p.end] as const));
  const tasks = all
    .flatMap((p): Task[] => {
      if (isTransition(p.action)) {
        return [
          {
            node: p.path,
            start: p.start,
            end: p.end,
            load: p.load,
            resources: p.load > 0 ? ["cook"] : [],
            ...p.action,
          },
        ];
      }
      const t = planned.get(p.path);
      if (t === undefined) return [];
      // A check stays the same distance from the step's start.
      const moved = p.start - t.start;
      const polls = t.polls === undefined ? undefined : t.polls.map((at) => at + moved);
      const additions = added.get(p.path);
      return [
        {
          ...t,
          start: p.start,
          end: p.end,
          ...(polls !== undefined ? { polls } : {}),
          ...(additions !== undefined ? { additions } : {}),
        },
      ];
    })
    .sort((a, b) => a.start - b.start || a.end - b.end || cmpStr(a.node, b.node));
  const owners = options.people && occupancyOf(ops, { tasks }, options.people);
  const issues = validate(ops, all, forced, stateful, windows, owners?.occupancy).map((issue) => {
    const late = /^(.*): ends after serving$/.exec(issue);
    const node = late?.[1];
    const end = node === undefined ? undefined : ends.get(node);
    const at = node === undefined ? undefined : ops.get(node)?.deadline?.at;
    return node === undefined || end === undefined || at === undefined
      ? issue
      : `${node}: ends ${fmt(end - at)} after serving`;
  });
  issues.push(...storageTimingIssues(kept, ops, tasks, lib));
  const refreshed = tasks.map(assigned);
  return {
    mode: timeline.mode,
    ...(timeline.appendedStorage ? { appendedStorage: true as const } : {}),
    ...(cleaningVariant && { cleaningVariant }),
    tasks: refreshed,
    // As in schedule(), measure freshness on the original food draws including time in storage steps.
    goals: measure(limitedBy(kept, chosen, lib), [...recipe, ...transitions]),
    issues: [
      ...new Set([
        ...serviceIssues,
        ...prepared.batchIssues,
        ...(owners?.issues ?? []),
        ...issues,
        ...scheduledItemIssues(ops, refreshed, opts, all),
      ]),
    ],
    ...(timeline.lexicon !== undefined ? { lexicon: timeline.lexicon } : {}),
  };
}

/**
 * A replan's moves and washes under the names the plan gave them: the same task at the same station before the
 * same hands-on step keeps its name, and one the plan didn't have takes a number the plan didn't use.
 */
function plannedNames(
  transitions: readonly Placed[],
  steps: readonly Placed[],
  timeline: Timeline,
  recorded: ReadonlyMap<string, Placed>,
): Placed[] {
  const inferred = new Set(timeline.tasks.filter((t) => t.kind !== "step").map((t) => t.node));
  const handsOn = (tasks: readonly TimedStep[]) =>
    tasks
      .filter((t) => t.load > 0 && t.end > t.start && !inferred.has(t.path))
      .sort((a, b) => a.start - b.start || cmpStr(a.path, b.path));
  const key = (action: { kind: string; target: string }, end: number, after: readonly TimedStep[]) =>
    JSON.stringify([action.kind, action.target, after.find((s) => s.start >= end)?.path]);
  const planned = timeline.tasks.map((t) => ({ path: t.node, start: t.start, end: t.end, load: t.load }));
  const plannedSteps = handsOn(planned);
  const names = new Map<string, string[]>();
  for (const t of timeline.tasks) {
    if (!isTransition(t)) continue;
    // A return to a station is a new walk, even before the same recipe step.
    if (t.kind === "move" && recorded.has(t.node)) continue;
    const k = key(t, t.end, plannedSteps);
    names.set(k, [...(names.get(k) ?? []), t.node]);
  }
  const used = new Set(planned.map((t) => t.path));
  const now = handsOn(steps.filter((s) => !s.addition));
  return transitions.map((t) => {
    const action = t.action;
    if (!isTransition(action)) throw new Error("Missing transition metadata");
    const name = names.get(key(action, t.end, now))?.shift();
    if (name !== undefined) return { ...t, path: name };
    const path = unusedTaskId(`${action.kind}@${action.target}`, used);
    used.add(path);
    return { ...t, path };
  });
}

/** What naming a move or wash reads of a task. */
type TimedStep = Pick<Placed, "path" | "start" | "end" | "load">;

interface HeatWait {
  readonly others?: readonly HeatWait[];
  readonly op: string;
  readonly at: "start" | "end";
}

// Any setter in the same run establishes the state. Use the first available rack.
function earliestSetter(edge: HeatWait, placed: ReadonlyMap<string, Placed>): HeatWait {
  const ready = (wait: HeatWait) => placed.get(wait.op)?.[wait.at] ?? Infinity;
  return edge.others?.reduce((best, next) => (ready(next) < ready(best) ? next : best), edge) ?? edge;
}

/**
 * Each change of state waits for the previous run to finish on that item. A preheat takes the
 * whole item until it ends. A bake that sets the state can share spare racks from its start.
 */
function heatWaits(
  bound: readonly Placed[],
  stateful: StatefulLanes,
  fixed: ReadonlyMap<string, Placed> = new Map(),
  restore = false,
): Map<string, HeatWait[]> {
  const waits = new Map<string, HeatWait[]>();
  for (const [lane, { items }] of stateful) {
    items.forEach((holds, item) => {
      let previous: readonly Slice[] = [];
      // A preheat the cook already started can bring a later temperature forward.
      // Finish its consumers before changing the oven back for a pending run.
      const actualStart = (run: readonly Slice[]): number => {
        const starts = run.flatMap((s) => {
          const p = fixed.get(s.path);
          return p === undefined ? [] : [p.start];
        });
        return starts.length ? Math.max(...starts) : Infinity;
      };

      const runs = heatRuns(slicesOf(bound, lane, item));
      runs.sort((a, b) => {
        const x = actualStart(a);
        const y = actualStart(b);
        return x === y ? 0 : x - y;
      });

      if (restore) {
        for (const run of [...runs]) {
          if (!run.some((s) => s.sets && fixed.has(s.path))) continue;
          const later = runs.find((r) => r[0].state === run[0].state && r[0].sets && !r.some((s) => fixed.has(s.path)));
          if (!later) continue;
          // Transfer only unfinished consumers. The cook's history stays fixed.
          for (let i = run.length - 1; i >= 0; i--) {
            const slice = run[i];
            if (slice && !slice.sets && !fixed.has(slice.path)) {
              later.push(slice);
              run.splice(i, 1);
            }
          }
          runs.splice(runs.indexOf(later), 1);
          runs.push(later);
        }
      }
      for (const run of runs) {
        const head = run.find((s) => s.sets && fixed.has(s.path)) ?? run[0];
        for (const t of run) {
          const before = waits.get(t.path) ?? [];
          if (!t.sets && head.sets) {
            const wait = (s: Slice): HeatWait => ({ op: s.path, at: s.units === holds ? "end" : "start" });
            before.push({ ...wait(head), others: run.filter((s) => s.sets && s !== head).map(wait) });
          } else {
            for (const prior of previous) before.push({ op: prior.path, at: "end" });
          }
          waits.set(t.path, before);
        }
        previous = run;
      }
    });
  }
  return waits;
}

// Reordering can require a walk or a wash even if the saved plan had none.
// The shared lane keeps those transitions and their handoffs in order.
function needsSharedLane(bound: readonly Placed[], move: number): boolean {
  if (bound.some((step) => isTransition(step.action) || step.raw)) return true;
  const stations = bound.flatMap((step) => (step.load > 0 && step.station ? [step.station] : []));
  return move > 0 && new Set(stations).size > 1;
}

type Lanes = (step: Placed, taken: readonly Placed[]) => Occupancy | undefined;

// Use separate lanes for work already planned together, including additions
// to passive steps. Check availability at the actual times after any delay.
function plannedLanes(
  ops: ReadonlyMap<string, Op>,
  shapes: ReadonlyMap<string, Placed>,
  windows: readonly Window[],
  occupancy: Occupancy,
): Lanes {
  const overlaps = (a: Placed, b: Placed) => Math.max(a.start, b.start) < Math.min(a.end, b.end);
  const available = (step: Placed) => {
    const owner = occupancy(stepOfTask(step));
    if (!owner) return false;
    const op = ops.get(step.path);
    const fits = (limits: readonly Window[]) =>
      (op ? opWindowProblems(limits, op, step) : inferredWindowProblems(limits, step.path, step)).length === 0;
    return fits(windows) && fits(owner.windows);
  };
  return (step, taken) => {
    const saved = shapes.get(step.path);
    if (!saved || !available(step)) return;
    for (const other of taken) {
      if ((other.load === 0 && !other.tethered) || !overlaps(step, other)) continue;
      const prior = shapes.get(other.path);
      if (!prior || !overlaps(saved, prior) || !available(other)) return;
    }
    return occupancy;
  };
}

/** The first time at or after `from` where the cook and the equipment have room for the whole task and its additions, with the gap from an earlier station or raw step. */
function firstFree(
  placed: readonly Placed[],
  from: number,
  dur: number,
  shape: Placed,
  op: Op | undefined,
  stateful: StatefulLanes,
  move: number,
  wash: number,
  close: ReadonlySet<string>,
  lanes?: Lanes,
): number {
  let start = from;
  for (;;) {
    const own = { ...shape, start, end: start + dur };
    const spans = [own, ...(op ? additionsOf(op, start, own.end) : [])];
    const blocked = spans.find((s, i) => {
      if (s.end <= s.start) return false;
      const taken = i ? [...placed, own] : placed;
      if (blockingResource(taken, s.start, s.end, s, true, lanes?.(s, taken)) !== undefined) return true;
      return s.heat.some(({ lane, item }) => {
        const over = taken.filter((x) => x.start < s.end && x.end > s.start);
        const slices = slicesOf([...over, s], lane, item);
        return itemProblems(slices, holdsOf(stateful, lane, item), lane, "overlap").length > 0;
      });
    });
    if (blocked) {
      const over = placed.filter((x) => x.start < blocked.end && x.end > blocked.start);
      if (over.length) {
        start += Math.min(...over.map((x) => x.end)) - blocked.start;
        continue;
      }
    }
    const self = shape.path;
    const gapSpans = [
      {
        path: shape.path,
        load: shape.load,
        start,
        end: start + dur,
        station: shape.station,
        raw: shape.raw,
        offset: 0,
      },
      ...(op
        ? additionsOf(op, start, start + dur).map((s) => ({
            path: s.path,
            addition: s.addition,
            load: s.load,
            start: s.start,
            end: s.end,
            station: s.station,
            raw: s.raw,
            offset: s.start - start,
          }))
        : []),
    ];
    const walk = move > 0 ? lastWalk(placed, shape.station, start) : undefined;
    const gaps =
      move > 0 || wash > 0
        ? gapSpans.flatMap((span) =>
            placed.flatMap((x) => {
              if (isTransition(x.action)) return [];
              const remaining = remainingMove(walk, x, span, move);
              if (
                stepOfTask(x) === self ||
                close.has(stepOfTask(x) ?? "") ||
                !closeAtStations(x, span, remaining, wash)
              )
                return [];
              const needed = gapNeeded(x, span, remaining, wash);
              return [{ x, offset: span.offset, needed }];
            }),
          )
        : [];
    if (gaps.length) {
      const next = Math.min(...gaps.map(({ x, offset, needed }) => x.end + needed - offset));
      if (next > start) {
        start = next;
        continue;
      }
    }
    return start;
  }
}
