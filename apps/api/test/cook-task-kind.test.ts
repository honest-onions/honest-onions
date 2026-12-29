import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildLibrary, expand, wrapLibrary } from "@honestonions/engines/core";
import { focusSteps } from "@honestonions/engines/render";
import { schedule } from "@honestonions/engines/schedule";
import { Bundle, parseStrictJson } from "@honestonions/recipe-schema";
import { kitchen, registry, lexicon, stations } from "../src/references.ts";
import { cookSteps, CookTaskSchema, CookTimelineSchema } from "../src/routes/cooks.ts";

const task = { node: "arbitrary-id", start: -30, end: 0, load: 100, resources: ["cook"], range: { min: 30, max: 30 } };

describe("Cook task kinds", () => {
  it("keeps the task identity independent of its action", () => {
    const actions = [
      { kind: "step" },
      { kind: "move", target: "stove" },
      { kind: "wash", target: "sink" },
      { kind: "clean", target: "board" },
      { kind: "preheat", target: "oven 2" },
      { kind: "storage", phase: "enter", source: "dough/divide" },
      { kind: "storage", phase: "exit", source: "dough/divide" },
    ];
    for (const action of actions) {
      expect(CookTaskSchema.parse({ ...task, ...action })).toEqual({ ...task, ...action });
    }
  });
  it("requires exactly the metadata of the indicated action", () => {
    for (const action of [
      {},
      { inferred: true },
      { kind: "move", target: "stove", inferred: true },
      { kind: "other" },
      { kind: "step", target: "sink" },
      { kind: "move", target: " " },
      { kind: "wash", phase: "enter" },
      { kind: "clean" },
      { kind: "preheat", target: "oven", phase: "exit" },
      { kind: "storage" },
      { kind: "storage", phase: "enter" },
      { kind: "storage", source: "mix" },
      { kind: "storage", phase: "exit", source: " " },
      { kind: "storage", phase: "enter", source: "mix", target: "pan" },
      { kind: "step", source: "mix" },
      { kind: "move", target: "pan", source: "mix" },
    ]) {
      expect(CookTaskSchema.safeParse({ ...task, ...action }).success).toBe(false);
    }
  });
});

describe("storage instructions in Cook and focus mode", () => {
  const dir = join(import.meta.dirname, "../../../fixtures/recipes");
  const library = buildLibrary(
    readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => Bundle.parse(parseStrictJson(readFileSync(join(dir, f), "utf8")))),
  );
  const { versions } = wrapLibrary(library);

  it.each([
    ["menu-chefsteps-tasting", "batch:demi-glace-beef/season", "exit", "beef demi-glace"],
    ["boeuf-bourguignon-chefsteps", "demi/season", "exit", "beef demi-glace"],
    ["pie-shell-blind-baked", "dough/divide", "exit", "pie dough"],
    ["thai-flank-steak-herb-salad", "reserve_marinade", "enter", "marinade"],
    ["french-onion-soup", "bake_ajar", "enter", "onions"],
  ])("names the stored food for %s even with an opaque event ID", (root, source, phase, name) => {
    const expansion = expand(library, root);
    const plan = schedule(expansion, library, { equipment: { kitchen, registry }, lexicon, stations });
    const timeline = CookTimelineSchema.parse(plan);
    const storage = timeline.tasks.find((t) => t.kind === "storage" && t.source === source);
    if (!storage) throw new Error(`Missing storage task for ${source}`);
    expect(storage).toMatchObject({ node: `${source}:${phase}`, phase });
    storage.node = "event-17";
    const version = versions.get(root)!.version;
    const steps = cookSteps({ library, root, version, issues: [] }, timeline, {}, {});
    const text = steps.find((s) => s.node === storage.node)?.text;
    expect(text).toContain(name);
    expect(text).toContain(phase === "exit" ? "out of storage" : "refrigerate");
    const tasks = plan.tasks.map((t) =>
      t.kind === "storage" && t.source === source ? { ...t, node: storage.node } : t,
    );
    const focus = focusSteps({ tasks }, expansion, library);
    expect(focus.find((s) => s.node === storage.node)?.text).toBe(text);
  });
});
