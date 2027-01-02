import { expect, test } from "vitest";
import { EXAMPLE_SOURCE as source, EXAMPLE_BUNDLE } from "../src/example.ts";
import { observe, checkedEvidence } from "../src/stage-evidence.ts";
import { suggestions, hintPrompt, disagreements } from "../src/ingredient-hints.ts";
import { reviewFlags } from "../src/experiment-review.ts";
import { bundleGraph, score } from "../src/eval.ts";
import { analyzePrompt, type Message } from "../src/prompts.ts";
import type { Complete } from "../src/pipeline.ts";

const good = JSON.stringify(EXAMPLE_BUNDLE);
const seen: (readonly Message[])[] = [];
function replies(...texts: string[]): Complete {
  seen.length = 0;
  return (messages) => {
    seen.push([...messages]);
    return Promise.resolve({ text: texts.shift() ?? "", costUsd: 0.125 });
  };
}

test("the pinned parser supplies exact amounts without rewriting optional or divided lines", () => {
  const recipe = {
    ...source,
    ingredients: ["2 onions, chopped", "1/2 cup chopped onions", "2-3 tbsp oil, divided", "salt, optional"],
  };
  const original = structuredClone(recipe);
  const hints = suggestions(recipe);
  expect(hints).toMatchObject([
    { line: 1, status: "partial", preparation: "chopped", amounts: [{ quantity: "2", measured: "before" }] },
    { line: 2, status: "parsed", amounts: [{ quantity: "1/2", unit: "cups", measured: "after" }] },
    { line: 3, status: "parsed", preparation: "divided", amounts: [{ quantity: "2", maximum: "3", unit: "tbsp" }] },
    { line: 4, status: "missing" },
  ]);
  expect(recipe).toEqual(original);
  const bad = suggestions(recipe, () => {
    throw new Error("private detail");
  });
  expect(bad.every((h) => h.status === "failed")).toBe(true);
  expect(hintPrompt(bad)).toBe("");
  expect(JSON.stringify(bad)).not.toContain("private detail");
});

test("only stage one receives hints and a conflicting amount remains reviewable against the directions", async () => {
  const recipe = {
    ...source,
    ingredients: [...source.ingredients.slice(0, 2), "2 cloves garlic, minced"],
    steps: [...source.steps, "Use only one clove."],
  };
  await observe(recipe, { complete: replies("{}", good, good) }, "", true);
  const baseline = structuredClone(seen);
  expect(baseline[0]).toEqual(analyzePrompt(recipe, []));
  const lines = suggestions(recipe);
  const assisted = await observe(recipe, { complete: replies("{}", good, good) }, hintPrompt(lines), true);
  expect(seen[0]?.[1]?.content).toBe(baseline[0]![1]!.content + hintPrompt(lines));
  expect(seen[0]?.[1]?.content).toContain("Use only one clove.");
  expect(seen.slice(1)).toEqual(baseline.slice(1));
  expect(disagreements(lines, assisted.built!)).toEqual([expect.stringContaining("Line 3")]);
});

function edit(change: (nodes: Record<string, unknown>[]) => void) {
  const draft = structuredClone(EXAMPLE_BUNDLE);
  change(draft.implementations[0]!.nodes);
  return JSON.stringify(draft);
}

test("one shared build exposes a recovered preheat, repairs and incremental cost and time", async () => {
  const build = edit((nodes) => {
    nodes.splice(3, 1);
    delete nodes.find((n) => n["id"] === "bake")?.["after"];
  });
  const final = edit((nodes) => {
    nodes[3]!["provenance"] = { inferred: true };
  });
  let tick = 0;
  const trial = await observe(
    { ...source, steps: ["Prepare a sheet.", source.steps[1]!] },
    { complete: replies("{}", "bad", build, "bad", final) },
    "",
    true,
    () => (tick += 1000),
  );
  expect(trial).toMatchObject({
    outcome: "changed",
    build: { calls: 3, costUsd: 0.375, repairs: 1, seconds: 1 },
    inference: { calls: 2, costUsd: 0.25, repairs: 1, seconds: 1 },
  });
  expect(seen).toHaveLength(5);
  expect(trial.built!.implementations[0]!.nodes.some((n) => n.id === "preheat")).toBe(false);
  expect(trial.inferred!.implementations[0]!.nodes.find((n) => n.id === "preheat")?.provenance?.inferred).toBe(true);
  const flags = reviewFlags(trial.built!, trial.inferred!, score(bundleGraph(trial.built!), trial.inferred!));
  expect(flags).toContain("Check extra or duplicated preheat");
  expect(flags.join(" ")).toContain("Inferred preheat");
});

test("an invented transfer remains visible even when alignment bypasses it", async () => {
  const transfer = edit((nodes) => {
    nodes.find((n) => n["id"] === "bake")!["in"] = ["move"];
    nodes.push({
      kind: "op",
      id: "move",
      technique: "transfer",
      text: "Transfer.",
      in: ["spread"],
      time: { duration: "1 min", attention: "active" },
      provenance: { inferred: true },
    });
  });
  const trial = await observe(source, { complete: replies("{}", good, transfer) }, "", true);
  expect(trial.outcome).toBe("changed");
  const result = score(bundleGraph(trial.built!), trial.inferred!);
  expect(result.dataRecall.hit).toBe(result.dataRecall.total);
  expect(reviewFlags(trial.built!, trial.inferred!, result).join(" ")).toContain("Inferred move");
});

test.each([
  { texts: ["{}", good, good], infer: true, outcome: "unchanged", calls: 3 },
  { texts: ["{}", good], infer: false, outcome: "skipped", calls: 2 },
  { texts: ["{}", good, "", ""], infer: true, outcome: "fallback", calls: 4 },
  { texts: ["{}", good, "invalid"], infer: true, outcome: "fallback", calls: 3 },
  { texts: ["{}", "invalid"], infer: true, outcome: "failed", calls: 2 },
  { texts: ["", ""], infer: true, outcome: "failed", calls: 2 },
  { texts: ["{}", "", ""], infer: true, outcome: "failed", calls: 3 },
])("accounts for $outcome over $calls calls", async ({ texts, infer, outcome, calls }) => {
  const trial = await observe(source, { complete: replies(...texts), maxRepairs: 0 }, "", infer);
  expect(trial.outcome).toBe(outcome);
  expect(trial.build.costUsd + trial.inference.costUsd).toBe(calls * 0.125);
  expect(checkedEvidence(trial, source, { infer, maxRepairs: 0 })).toEqual(trial);
  expect(() =>
    checkedEvidence({ ...trial, build: { ...trial.build, calls: 0 } }, source, { infer, maxRepairs: 0 }),
  ).toThrow();
});

test("old results and impossible stage histories do not supply a comparison", async () => {
  const trial = await observe(source, { complete: replies("{}", good, good) }, "", true);
  const check = (raw: unknown) => checkedEvidence(raw, source, { infer: true, maxRepairs: 2 });
  expect(() => check({ ...trial, inferred: undefined, outcome: "fallback" })).toThrow();
  const failed = await observe(source, { complete: replies("{}", "invalid", "invalid"), maxRepairs: 1 }, "", true);
  expect(() => check(failed)).toThrow();
  const empty = await observe(source, { complete: replies("{}", good, "", "") }, "", true);
  expect(check(empty)).toEqual(empty);
  expect(() => check({ bundle: trial.inferred, calls: 3 })).toThrow();
  expect(() => check({ ...trial, outcome: "changed" })).toThrow();
  expect(() => check({ ...trial, built: undefined })).toThrow();
  expect(() => check({ ...trial, inference: { ...trial.inference, repairs: 2 } })).toThrow();
  expect(() => checkedEvidence(trial, { ...source, id: "another" }, { infer: true, maxRepairs: 2 })).toThrow();
});
