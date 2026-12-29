import { Bundle } from "@honestonions/recipe-schema";
import { loadLexicon, techniqueNames } from "@honestonions/techniques";
import { describe, expect, test } from "vitest";
import { bundleGraph, score, total, type ScoredGraph } from "../src/eval.ts";
import { EXAMPLE_BUNDLE, EXAMPLE_SOURCE } from "../src/example.ts";
import { validateDraft } from "../src/validate.ts";
import { f1, resultsTable } from "../src/report.ts";

const verbs = techniqueNames(loadLexicon());

function example(): Bundle {
  const result = validateDraft(JSON.stringify(EXAMPLE_BUNDLE), EXAMPLE_SOURCE);
  if (!result.ok) throw new Error(result.problems.join("\n"));
  return Bundle.parse(result.bundle);
}

const node = (id: string, text: string, step: number) => ({ id, text, steps: [step] });

/** A word-level gold graph of the example, as a flow-graph corpus would annotate it. */
const corpusGold: ScoredGraph = {
  ingredients: [node("f1", "butter", 2), node("f2", "garlic", 2), node("f3", "bread", 2)],
  ops: [node("heat", "Heat", 1), node("mix", "Mix", 2), node("spread", "spread", 2), node("bake", "bake", 2)],
  edges: [
    { from: "f1", to: "mix", label: "data" },
    { from: "f2", to: "mix", label: "data" },
    { from: "mix", to: "spread", label: "data", via: "eq" },
    { from: "f3", to: "spread", label: "data" },
    { from: "spread", to: "bake", label: "data" },
    { from: "heat", to: "bake", label: "after" },
  ],
};

describe("score", () => {
  test("a conversion that matches its gold graph scores full marks", () => {
    const result = score(corpusGold, example());
    expect(result.ops).toEqual({ hit: 4, total: 4 });
    expect(result.ingredients).toEqual({ hit: 3, total: 3 });
    expect(result.dataRecall).toEqual({ hit: 5, total: 5 });
    expect(result.dataPrecision).toEqual({ hit: 5, total: 5 });
    expect(result.eqRecall).toEqual({ hit: 1, total: 1 });
    expect(result.ingredientEdgePrecision).toEqual({ hit: 3, total: 3 });
    expect(result.stepEdgePrecision).toEqual({ hit: 2, total: 2 });
    expect(result.stepEdgeRecall).toEqual({ hit: 2, total: 2 });
    expect(result.afterRecall).toEqual({ hit: 1, total: 1 });
    expect(result.orderRecall).toEqual(result.orderPrecision);
    expect(result.orderRecall.hit).toBe(result.orderRecall.total);
    expect(result.time).toEqual({ hit: 6, total: 6 });
  });

  test("two gold verbs in one converted step are merged, not missed; a wrong edge costs both ways", () => {
    const result = score(
      {
        ...corpusGold,
        ops: [node("stir", "stir", 2), ...corpusGold.ops],
        edges: [
          ...corpusGold.edges.filter((e) => e.from !== "f3"),
          { from: "stir", to: "mix", label: "data" },
          { from: "f3", to: "mix", label: "data" },
        ],
      },
      example(),
    );
    expect(result.merged).toBe(1);
    expect(result.dataRecall).toEqual({ hit: 4, total: 5 });
    expect(result.dataPrecision).toEqual({ hit: 4, total: 5 });
    expect(result.ingredientEdgePrecision).toEqual({ hit: 2, total: 3 });
    expect(result.ingredientEdgeRecall).toEqual({ hit: 2, total: 3 });
    expect(result.stepEdgePrecision).toEqual({ hit: 2, total: 2 });
  });

  test("an after edge and a data edge with the same endpoints are different predictions", () => {
    const changed = score(
      {
        ...corpusGold,
        edges: corpusGold.edges.map((edge) =>
          edge.to === "bake" ? { ...edge, label: edge.label === "after" ? "data" : "after" } : edge,
        ),
      },
      example(),
    );
    expect(changed.stepEdgePrecision).toEqual({ hit: 1, total: 2 });
    expect(changed.stepEdgeRecall).toEqual({ hit: 1, total: 2 });
    expect(changed.afterPrecision).toEqual({ hit: 0, total: 1 });
    expect(changed.afterRecall).toEqual({ hit: 0, total: 1 });
    expect(f1(changed.afterPrecision, changed.afterRecall)).toBe("0.0");
  });

  test("a step the source doesn't say is bypassed, not scored", () => {
    const bundle = example();
    const [impl] = bundle.implementations;
    const bake = impl?.nodes.find((n) => n.id === "bake");
    if (impl === undefined || bake?.kind !== "op") throw new Error("no bake step");
    const carried = bundleGraph({
      ...bundle,
      implementations: [
        {
          ...impl,
          nodes: [
            ...impl.nodes.filter((n) => n.id !== "bake"),
            {
              id: "carry",
              kind: "op",
              technique: verbs.get("transfer")!.id,
              text: "Carry it over.",
              in: ["spread"],
              provenance: { inferred: true },
            },
            { ...bake, in: ["carry"] },
          ],
        },
      ],
    });
    expect(carried.edges).toContainEqual({ from: "spread", to: "bake", label: "data" });
    expect(carried.edges.some((e) => e.from === "carry" || e.to === "carry")).toBe(false);
  });

  test("against a hand-converted bundle, amounts, units, and Products are compared", () => {
    const gold = bundleGraph(example());
    const same = score(gold, example());
    expect([same.quantity, same.unit, same.product]).toEqual([
      { hit: 3, total: 3 },
      { hit: 3, total: 3 },
      { hit: 3, total: 3 },
    ]);
    const other = score(
      {
        ...gold,
        ingredients: gold.ingredients.map((i) => (i.id === "butter" ? { ...i, qty: "3 [tsp_us]" } : i)),
      },
      example(),
    );
    expect(other.quantity).toEqual({ hit: 3, total: 3 });
    expect(other.unit).toEqual({ hit: 2, total: 3 });
  });

  test("scores rates before whole-count rounding and treats an unresolved prediction as missing", () => {
    const bread = (qty: string): Bundle => {
      const bundle = example();
      const input = bundle.implementations[0]?.nodes.find((node) => node.id === "bread");
      if (input?.kind !== "input") throw new Error("missing bread");
      input.qty = qty;
      const product = bundle.products?.find((p) => p.id === input.product);
      if (!product) throw new Error("missing Product");
      product.round_to = "1 {slice}";
      return Bundle.parse(bundle);
    };
    // The recipe yields two slices. A quarter per slice gives exactly half a slice before rounding.
    const gold = bundleGraph(bread("1/2 {slice}"));
    expect(score(gold, bread("1/4 {slice} per {slice}")).quantity).toEqual({ hit: 3, total: 3 });
    expect(score(gold, bread("1/2 {slice} per {slice}")).quantity).toEqual({ hit: 2, total: 3 });
    expect(score(gold, bread("$missing")).quantity).toEqual({ hit: 2, total: 3 });
  });

  test("a rate range collapsed by a zero parameter counts as missing on either side", () => {
    const bundle = example();
    const impl = bundle.implementations[0]!;
    impl.params["guests"] = { kind: "quantity", default: "0 {guest}" };
    const bread = impl.nodes.find((node) => node.id === "bread");
    if (bread?.kind !== "input") throw new Error("missing bread");
    bread.qty = "1-2 {slice} per {guest}";
    const collapsed = Bundle.parse(bundle);
    const result = score(bundleGraph(example()), collapsed);
    expect(result.quantity).toEqual({ hit: 2, total: 3 });
    expect(result.unit).toEqual({ hit: 2, total: 3 });
    expect(score(bundleGraph(collapsed), example()).quantity).toEqual({ hit: 2, total: 2 });
  });
});

describe("resultsTable", () => {
  test("uses each side's edge counts, including unmatched predictions, and leaves coreference recall-only", () => {
    const partial = score(
      {
        ...corpusGold,
        ingredients: corpusGold.ingredients.filter((i) => i.id !== "f3"),
        edges: [
          ...corpusGold.edges.filter((e) => e.from !== "f3" && e.from !== "spread"),
          { from: "heat", to: "mix", label: "after" },
        ],
      },
      example(),
    );
    expect(partial.ingredientEdgePrecision).toEqual({ hit: 2, total: 3 });
    expect(partial.stepEdgePrecision).toEqual({ hit: 1, total: 2 });
    expect(partial.afterPrecision).toEqual({ hit: 1, total: 1 });
    expect(partial.afterRecall).toEqual({ hit: 1, total: 2 });
    const records = [partial, score(corpusGold, example())].map((s) => ({
      valid: true,
      firstTry: true,
      calls: 3,
      costUsd: 0,
      score: s,
    }));
    const table = resultsTable([{ name: "m", records }]);
    expect(table).toContain("| Precision: ingredient to step | 83.3% |");
    expect(table).toContain("| Recall: ingredient to step | 100.0% |");
    expect(table).toContain("| F1: ingredient to step | 90.9 |");
    expect(table).toContain("| Precision: step to step | 75.0% |");
    expect(table).toContain("| Recall: step to step | 100.0% |");
    expect(table).toContain("| F1: step to step | 85.7 |");
    expect(table).toContain("| After edge precision / recall | 100.0% / 66.7% |");
    expect(table).toContain("| After edge F1 | 80.0 |");
    expect(table).toContain("| Recall: identity (eq) | 100.0% |");
    expect(table).not.toMatch(/(?:[Pp]recision|F1).*identity/);
  });

  test("a column per run, with counts added across recipes", () => {
    const one = score(corpusGold, example());
    expect(total([one, one])?.dataRecall).toEqual({ hit: 10, total: 10 });
    expect(f1({ hit: 1, total: 2 }, { hit: 1, total: 1 })).toBe("66.7");
    const record = { valid: true, firstTry: false, calls: 4, costUsd: 0.01, score: one };
    const failed = { valid: false, firstTry: false, calls: 4, costUsd: 0.03 };
    const table = resultsTable([{ name: "m, prompt-1", records: [record, failed] }]);
    expect(table).toContain("| Metric | m, prompt-1 |");
    expect(table).toContain("| Valid | 50.0% |");
    expect(table).toContain("| Cost per recipe (USD) | 0.0200 |");
    expect(table).toContain("| Data edge F1 | 100.0 |");
  });
});
