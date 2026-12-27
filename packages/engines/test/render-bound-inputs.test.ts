import { describe, expect, it } from "vitest";
import { Bundle, FORMAT } from "@honestonions/recipe-schema";
import { buildLibrary, expand } from "../src/core/index.ts";
import { renderExpansion, renderImplementation, stepText } from "../src/render/index.ts";
import { shoppingList } from "../src/scale/index.ts";

const tea = (id: string, product: string, qty: string) => ({
  id,
  kind: "use",
  product: "tea",
  qty: "1 {mug}",
  measured: "after",
  select: { implementation: "make-tea" },
  bind: { sweetener: { product, qty } },
});

const lib = buildLibrary([
  Bundle.parse({
    format: FORMAT,
    products: [
      { id: "sweetener", name: "sweetener" },
      { id: "sugar", name: "brown sugar", is_a: ["sweetener"] },
      { id: "syrup", name: "maple syrup", is_a: ["sweetener"] },
      { id: "tea", name: "tea" },
    ],
    implementations: [
      {
        id: "make-tea",
        produces: [{ port: "out", product: "tea" }],
        params: { mugs: { kind: "scale", default: "1 {mug}" } },
        nodes: [
          { id: "sweetener", kind: "input", product: "sweetener", open: true },
          { id: "stir", kind: "op", technique: "stir", text: "Stir in {sweetener}.", in: ["sweetener"] },
        ],
        outputs: { out: { from: "stir" } },
      },
      {
        id: "tea-pair",
        produces: [
          { port: "first", product: "tea" },
          { port: "second", product: "tea" },
        ],
        params: { pairs: { kind: "scale", default: "1 {pair}" } },
        nodes: [tea("first", "sugar", "5 g"), tea("second", "syrup", "8 g")],
        outputs: { first: { from: "first" }, second: { from: "second" } },
      },
    ],
  }),
]);

describe("open inputs in cooking instructions", () => {
  it("names each use's bound Product with the scaled amount on the shopping list", () => {
    const exp = expand(lib, "tea-pair", { params: { pairs: "2 {pair}" } });
    expect(lib.issues).toEqual([]);
    expect(exp.issues).toEqual([]);
    expect(shoppingList(exp, lib).lines).toMatchObject([
      { product: "sugar", totals: ["10 g"] },
      { product: "syrup", totals: ["16 g"] },
    ]);
    const steps = exp.nodes.filter((n) => n.node.kind === "op");
    expect(steps.map((n) => [n.path, stepText(n, exp, lib)])).toEqual([
      ["first/stir", "Stir in 10 g brown sugar."],
      ["second/stir", "Stir in 16 g maple syrup."],
    ]);
  });

  it("keeps the authored card generic after rendering both uses", () => {
    const child = lib.implementations.get("make-tea")!;
    const card = renderImplementation(child, lib);
    expect(card).toContain("Stir in sweetener.");
    const text = renderExpansion(expand(lib, "tea-pair"), lib);
    expect(text).toContain("Stir in 5 g brown sugar.");
    expect(text).toContain("Stir in 8 g maple syrup.");
    expect(renderImplementation(child, lib)).toBe(card);
  });
});
