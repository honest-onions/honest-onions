import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { Bundle, parseStrictJson } from "../../packages/recipe-schema/src/index.ts";
import { buildLibrary, expand } from "../../packages/engines/src/core/index.ts";
import { scheduleProblem } from "../../packages/engines/src/schedule/index.ts";
import { compareResult } from "./compare.mjs";

const fixture = new URL("../../fixtures/recipes/whipped-cream.json", import.meta.url);
const lib = buildLibrary([Bundle.parse(parseStrictJson(readFileSync(fixture, "utf8")))]);
const exp = expand(lib, "irish-coffee");

// CP-SAT returns times only. Whipping first leaves the cream waiting 15 s
// while the drink is mixed, costing 15 / 7200 in freshness.
const oracle = {
  status: "optimal",
  goals: { F: 0.002, S: 41, O: 0 },
  schedule: [
    { node: "cream/whisk", start: -41, end: -30 },
    { node: "mix", start: -30, end: -15 },
    { node: "float", start: -15, end: 0 },
  ],
};

test("replays oracle times as recipe steps with the required storage condition", () => {
  const row = compareResult(scheduleProblem(exp, lib), exp, lib, {}, oracle);
  expect(row.storage).toEqual({ "cream/whisk": "fridge" });
  expect(row.engineGoals).toEqual(oracle.goals);
  expect(row.gap).toEqual({ F: 0, S: 0, O: 0 });
});

test("rejects a cleaning in a witness limited to recipe steps", () => {
  const problem = scheduleProblem(exp, lib);
  problem.tasks.find((task) => task.node === "mix").cleaning = true;
  expect(() => compareResult(problem, exp, lib, {}, oracle)).toThrow("bad oracle task mix");
});

test("rejects an inferred action in place of a recipe step", () => {
  const result = structuredClone(oracle);
  result.schedule.find((task) => task.node === "mix").kind = "wash";
  expect(() => compareResult(scheduleProblem(exp, lib), exp, lib, {}, result)).toThrow("bad oracle task mix");
});
