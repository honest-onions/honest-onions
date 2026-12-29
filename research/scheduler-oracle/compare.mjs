// Optional Node adapter for the engine's public JSON problem, heuristic and validator.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Bundle, EquipmentSnapshot, EquipmentTypes, parseStrictJson } from "../../packages/recipe-schema/src/index.ts";
import { loadLexicon } from "../../packages/techniques/src/index.ts";
import {
  buildEquipmentRegistry,
  buildLibrary,
  expand,
  resolveEquipment,
} from "../../packages/engines/src/core/index.ts";
import {
  compareGoals,
  schedule,
  scheduleProblem,
  stationDataOf,
  validateTimeline,
} from "../../packages/engines/src/schedule/index.ts";

// validateTimeline checks hard constraints only. Reuse the engine's own
// scoring path for the witness, including operation order and additions.
import { prepareSchedule } from "../../packages/engines/src/schedule/problem.ts";
import { squeeze, windowSpan } from "../../packages/engines/src/schedule/availability.ts";
import { buildGroups } from "../../packages/engines/src/schedule/placement.ts";
import { limitedBy, tasksStored } from "../../packages/engines/src/schedule/storage-plan.ts";
import { measure, placedOf, storedBy } from "../../packages/engines/src/schedule/validation.ts";

// validateTimeline checks availability but does not constrain durations.
// Replay the planner's duration rules at the witness times.
function matchesDuration(windows, op, placed, grouped) {
  const { start, end } = placed;
  if (windowSpan(windows, op, start) === end - start) return true;
  const asked = end - op.dur;
  if (grouped || windowSpan(windows, op, asked) !== undefined) return false;
  return squeeze(windows, op, asked)?.start === start;
}

export function compare(problem, exp, lib, opts, python) {
  const oracle = JSON.parse(
    execFileSync(python, ["-B", join(import.meta.dirname, "oracle.py"), "--optimize"], {
      input: JSON.stringify(problem),
      encoding: "utf8",
    }),
  );
  return compareResult(problem, exp, lib, opts, oracle);
}

// Replay a solver result independently of the optional Python process.
export function compareResult(problem, exp, lib, opts, oracle) {
  const { root, mode } = problem;
  // Both schedule() and validateTimeline() require successful grouping.
  if (!problem.forcedWaitsAvailable) {
    return { root, mode, oracle, heuristic: { status: "unavailable", issues: problem.issues } };
  }
  const heuristic = schedule(exp, lib, opts);
  const issues = [...new Set([...heuristic.issues, ...validateTimeline(exp, lib, heuristic, opts)])];
  const row = { root, mode, oracle, heuristic: { goals: heuristic.goals, issues } };
  if (oracle.schedule) {
    // The solver excludes inferred cleanings, transitions and storage choices.
    const { ops, stateful, pools, windows } = prepareSchedule(exp, lib, opts);
    const grouped = new Set(
      buildGroups(ops, new Map(), pools).flatMap(({ offsets }) => (offsets.size > 1 ? [...offsets.keys()] : [])),
    );
    // Rebuild single-lane bindings. validateTimeline reconstructs additions.
    if (oracle.schedule.length !== problem.tasks.length) throw new Error("wrong number of oracle tasks");
    const placements = new Map(oracle.schedule.map((p) => [p.node, p]));
    const tasks = problem.tasks.map(({ node, range, load, needs, assignment, cleaning }) => {
      const placed = placements.get(node);
      const op = ops.get(node);
      // Only recipe steps have a raw op with no inferred action. The solver supplies times alone.
      if (
        !op ||
        op.action ||
        cleaning ||
        !placed ||
        (placed.kind !== undefined && placed.kind !== "step") ||
        !matchesDuration(windows, op, placed, grouped.has(node))
      ) {
        throw new Error("bad oracle task " + node);
      }
      const resources = [...(load ? ["cook"] : []), ...needs.flatMap((n) => n.lanes)];
      const { start, end } = placed;
      return { node, kind: "step", start, end, range, load, resources, ...(assignment ? { assignment } : {}) };
    });
    const timeline = { tasks, mode, goals: oracle.goals, issues: [] };
    // Steps with a single storage limit can still require a named condition.
    // Use the same food draws and serving deadlines as the planner.
    const placed = placedOf(ops, timeline, stateful, pools);
    const chosen = storedBy(tasksStored(ops, placed, lib));
    for (const task of tasks) {
      if (chosen.has(task.node)) task.stored = chosen.get(task.node);
    }
    if (chosen.size) row.storage = Object.fromEntries(chosen);
    const errors = validateTimeline(exp, lib, timeline, opts);
    if (errors.length) throw new Error("oracle schedule rejected by the engine\n" + errors.join("\n"));
    row.engineGoals = measure(limitedBy(ops, chosen, lib), placed);
    const mismatch = ["F", "S", "O"].filter((goal) => row.engineGoals[goal] !== oracle.goals[goal]);
    if (mismatch.length) row.scoreMismatch = mismatch;
    else if (oracle.status === "optimal" && !issues.length) {
      const a = heuristic.goals;
      const b = row.engineGoals;
      row.gap = { F: Math.round((a.F - b.F) * 1000) / 1000, S: a.S - b.S, O: a.O - b.O };
      row.comparison = Math.sign(compareGoals(mode, a, b));
    }
  }
  return row;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    options: { python: { type: "string", default: "python3" }, "cook-only": { type: "boolean" } },
    allowPositionals: true,
  });
  if (!positionals.length) throw new Error("supply one or more public fixture Implementation ids");

  const read = (path) => parseStrictJson(readFileSync(path, "utf8"));
  const fixtures = join(import.meta.dirname, "../../fixtures/recipes");
  const lib = buildLibrary(
    readdirSync(fixtures)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => Bundle.parse(read(join(fixtures, f)))),
  );
  if (lib.issues.length) throw new Error(lib.issues.join("\n"));
  const ref = join(import.meta.dirname, "../../packages/reference-data");
  const registry = buildEquipmentRegistry(
    EquipmentTypes.parse(read(join(ref, "equipment-types.json"))).equipment_types,
  );
  const kitchen = resolveEquipment(
    EquipmentSnapshot.parse(read(join(ref, "kitchens/typical-us-apartment.json"))),
    registry,
  );
  const stations = stationDataOf(read(join(ref, "stations.json")));
  const lexicon = loadLexicon();
  const config = values["cook-only"] ? "cook-only" : "default";

  for (const root of positionals) {
    if (!lib.implementations.has(root)) throw new Error("unknown recipe " + root);
    for (const mode of ["jit", "relaxed"]) {
      const opts = { lexicon, mode, ...(values["cook-only"] ? {} : { equipment: { kitchen, registry }, stations }) };
      const exp = expand(lib, root);
      const problem = scheduleProblem(exp, lib, opts);
      console.log(JSON.stringify({ config, ...compare(problem, exp, lib, opts, values.python) }));
    }
  }
}
