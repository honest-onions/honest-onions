import { Implementation } from "@honestonions/recipe-schema";
import { describe, expect, it } from "vitest";
import { buildLibrary, expand, graphIssues } from "../src/core/index.ts";
import {
  replan,
  schedule,
  scheduleProblem,
  startPrerequisites,
  validateTimeline,
  type Timeline,
} from "../src/schedule/index.ts";
import { productId, techniqueId } from "./references.ts";

const by = (timeline: Timeline, node: string) => timeline.tasks.find((t) => t.node === node)!;
const passive = (technique: string, duration: string) => ({
  technique: techniqueId(technique),
  text: technique,
  time: { attention: "passive", duration },
});
const asMade = { max: "1 min" };
const fridge = {
  condition: "fridge",
  max: "2 h",
  enter: passive("chill", "1 min"),
  exit: passive("warm", "1 min"),
};

function recipe(start: "draw" | "after" | "both" | "neither", storage: object[], interject: object = { at: "4 min" }) {
  const immediate = start === "draw" || start === "both";
  const from = "make.supply";
  const impl = Implementation.parse({
    id: "additions",
    params: {},
    produces: [{ port: "out", product: productId("water") }],
    nodes: [
      { id: "make", kind: "op", ...passive("mix", "1 min"), out: { supply: { qty: "1 L" } }, storage },
      {
        id: "finish",
        kind: "op",
        ...passive("simmer", "6 min"),
        after: start === "after" || start === "both" ? ["make"] : [],
        in: [...(immediate ? [{ from, qty: "500 mL" }] : []), { from, qty: immediate ? "500 mL" : "1 L", interject }],
      },
    ],
    outputs: { out: { from: "finish" } },
  });
  expect(graphIssues(impl)).toEqual([]);
  const lib = buildLibrary([{ format: "recipe-graph/1.0", implementations: [impl] }]);
  const exp = expand(lib, impl.id);
  const timeline = schedule(exp, lib);
  return { exp, lib, timeline };
}

const onTime = { now: -3600, done: [], running: [] };

describe("storage for additions during one step (#141)", () => {
  it.each(["draw", "after", "both"] as const)(
    "measures the wait through the last draw when the start requires %s",
    (start) => {
      const { exp, lib, timeline } = recipe(start, [asMade]);
      const problem = scheduleProblem(exp, lib);
      expect(problem.tasks.find((t) => t.node === "make")?.successors).toMatchObject([
        { op: "finish", lag: { first: 0, last: 240 }, allowedWait: 60 },
      ]);
      expect(by(timeline, "make").end).toBe(by(timeline, "finish").start);
      expect(startPrerequisites(exp, lib, timeline).get("finish")).toEqual(["make"]);
      const wait = ["make: waits 4 min for finish, but keeps 1 min"];
      expect(timeline.issues).toEqual(wait);
      expect(timeline.goals.F).toBe(4);
      expect(validateTimeline(exp, lib, timeline)).toEqual(wait);
      expect(replan(exp, lib, timeline, onTime)).toMatchObject({ issues: wait, goals: timeline.goals });
    },
  );

  it.each(["draw", "after", "both"] as const)("stores the late portion when the start requires %s", (start) => {
    const { exp, lib, timeline } = recipe(start, [asMade, fridge]);
    const make = by(timeline, "make");
    const finish = by(timeline, "finish");
    expect(make.stored).toBe("fridge");
    expect(make.end).toBe(finish.start);
    expect(by(timeline, "make:enter").start).toBe(make.end);
    expect(by(timeline, "make:exit").end).toBe(finish.start + 240);
    expect(startPrerequisites(exp, lib, timeline).get("finish")).toEqual(["make"]);
    expect(timeline.issues).toEqual([]);
    expect(timeline.goals.F).toBe(0.033);
    expect(validateTimeline(exp, lib, timeline)).toEqual([]);
    expect(replan(exp, lib, timeline, onTime)).toMatchObject({
      tasks: timeline.tasks,
      goals: timeline.goals,
      issues: [],
    });
  });

  it("keeps the producer as a prerequisite without inventing a draw at the start for after", () => {
    const { exp, lib, timeline } = recipe("after", [asMade, { ...fridge, enter: passive("chill", "3 min") }]);
    expect(timeline.issues).toEqual([]);
    // Make and chill two minutes earlier. Four minutes of storage work fit
    // before the addition six minutes later, but not before the step starts.
    const tasks = timeline.tasks.map((t) =>
      t.node === "make" || t.node === "make:enter" ? { ...t, start: t.start - 120, end: t.end - 120 } : t,
    );
    const edited = { ...timeline, tasks };
    expect(validateTimeline(exp, lib, edited)).toEqual([]);
    expect(replan(exp, lib, edited, { now: 0, done: tasks, running: [] }).issues).toEqual([]);
    const early = tasks.map((t) => (t.node === "finish" ? { ...t, start: by(edited, "make").end - 1 } : t));
    expect(validateTimeline(exp, lib, { ...timeline, tasks: early })).toContain("finish starts before make ends");
  });

  it("recomputes the last draw from the actual duration of a stretched step", () => {
    const { exp, lib, timeline } = recipe("draw", [{ max: "4 min" }], { before: "end", for: "2 min" });
    expect(timeline.issues).toEqual([]);
    // Start both steps one minute earlier but finish at the original time.
    const tasks = timeline.tasks.map((t) => ({
      ...t,
      start: t.start - 60,
      end: t.node === "finish" ? t.end : t.end - 60,
    }));
    const issues = ["make: waits 5 min for finish, but keeps 4 min"];
    expect(validateTimeline(exp, lib, { ...timeline, tasks })).toEqual(issues);
    const replay = replan(exp, lib, timeline, { now: 0, done: tasks, running: [] });
    expect(replay.issues).toEqual(issues);
    expect(replay.goals.F).toBe(1.25);
  });

  it("lets a timed draw alone overlap its producer", () => {
    const { exp, lib, timeline } = recipe("neither", [asMade, fridge]);
    expect(by(timeline, "make").end).toBe(by(timeline, "finish").start + 240);
    expect(startPrerequisites(exp, lib, timeline).get("finish")).toEqual([]);
    expect(timeline.issues).toEqual([]);
    expect(by(timeline, "make").stored).toBeUndefined();
  });
});
