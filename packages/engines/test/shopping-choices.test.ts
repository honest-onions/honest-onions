import { productId } from "./references.ts";
import { Bundle, FORMAT } from "@honestonions/recipe-schema";
import { describe, expect, it } from "vitest";
import { buildLibrary, expand } from "../src/core/index.ts";
import { shoppingList } from "../src/scale/index.ts";

const bundle = Bundle.parse({
  format: FORMAT,
  products: [
    { id: productId("peanut-butter"), slug: "peanut-butter", name: "Peanut butter" },
    { id: productId("oil"), slug: "oil", name: "Oil" },
    { id: productId("dressing"), slug: "dressing", name: "Dressing" },
  ],
  implementations: [
    {
      id: "dressing",
      produces: [{ port: "out", product: productId("dressing") }],
      params: {},
      nodes: [
        {
          id: "base",
          kind: "choice",
          default: "",
          options: {
            "": { product: productId("peanut-butter"), qty: "10 g" },
            oil: { product: productId("oil"), qty: "5 g" },
          },
        },
      ],
      outputs: { out: { from: "base" } },
    },
  ],
});
const lib = buildLibrary([bundle]);

describe("shopping totals for a choice with an empty option key", () => {
  it.each([
    { by: "default", opts: {} },
    { by: "cook", opts: { choose: { base: "" } } },
  ])("includes the peanut butter selected by $by", ({ by, opts }) => {
    expect(lib.issues).toEqual([]);
    const exp = expand(lib, "dressing", opts);
    expect(exp.issues).toEqual([]);
    expect(exp.decisions).toMatchObject([{ path: "base", option: "", by }]);
    expect(shoppingList(exp, lib).lines).toMatchObject([
      { product: productId("peanut-butter"), totals: ["10 g"], parts: [{ qty: "10 g" }] },
    ]);
  });

  it("replaces the peanut butter with the amount of oil the cook chose", () => {
    const exp = expand(lib, "dressing", { choose: { base: "oil" } });
    expect(exp.issues).toEqual([]);
    expect(shoppingList(exp, lib).lines).toMatchObject([
      { product: productId("oil"), totals: ["5 g"], parts: [{ qty: "5 g" }] },
    ]);
  });

  it("adds nothing when the selection is missing", () => {
    const exp = expand(lib, "dressing");
    const nodes = exp.nodes.map(({ option: _option, ...node }) => node);
    expect(shoppingList({ ...exp, nodes, decisions: [] }, lib).lines).toEqual([]);
  });
});
