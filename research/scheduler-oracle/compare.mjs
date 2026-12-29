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
const registry = buildEquipmentRegistry(EquipmentTypes.parse(read(join(ref, "equipment-types.json"))).equipment_types);
const kitchen = resolveEquipment(
  EquipmentSnapshot.parse(read(join(ref, "kitchens/typical-us-apartment.json"))),
  registry,
);
const stations = stationDataOf(read(join(ref, "stations.json")));
const lexicon = loadLexicon();
const config = values["cook-only"] ? "cook-only" : "default";

function compare(root, mode) {
  const opts = { lexicon, mode, ...(values["cook-only"] ? {} : { equipment: { kitchen, registry }, stations }) };
  const exp = expand(lib, root);
  const problem = scheduleProblem(exp, lib, opts);
  const oracle = JSON.parse(
    execFileSync(values.python, ["-B", join(import.meta.dirname, "oracle.py"), "--optimize"], {
      input: JSON.stringify(problem),
      encoding: "utf8",
    }),
  );
  const heuristic = schedule(exp, lib, opts);
  const issues = [...new Set([...heuristic.issues, ...validateTimeline(exp, lib, heuristic, opts)])];
  const row = { config, root, mode, oracle, heuristic: { goals: heuristic.goals, issues } };
  if (oracle.schedule) {
    // Fixed durations and single lanes only. Rebuild loads and resource bindings
    // from the export. validateTimeline reconstructs addition intervals.
    const placements = new Map(oracle.schedule.map((p) => [p.node, p]));
    const tasks = problem.tasks.map(({ node, duration, range, load, needs }) => {
      const placed = placements.get(node);
      if (!placed || placed.end - placed.start !== duration) throw new Error("bad oracle task " + node);
      const resources = [...(load ? ["cook"] : []), ...needs.flatMap((n) => n.lanes)];
      return { ...placed, range, load, resources };
    });
    const timeline = { tasks, mode, goals: oracle.goals, issues: [] };
    const errors = validateTimeline(exp, lib, timeline, opts);
    if (errors.length) throw new Error("oracle schedule rejected by the engine\n" + errors.join("\n"));
    if (oracle.status === "optimal" && !issues.length) {
      const a = heuristic.goals;
      const b = oracle.goals;
      row.gap = { F: Math.round((a.F - b.F) * 1000) / 1000, S: a.S - b.S, O: a.O - b.O };
      row.comparison = Math.sign(compareGoals(mode, a, b));
    }
  }
  return row;
}

for (const root of positionals) {
  if (!lib.implementations.has(root)) throw new Error("unknown recipe " + root);
  for (const mode of ["jit", "relaxed"]) console.log(JSON.stringify(compare(root, mode)));
}
