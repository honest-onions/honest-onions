import { Bundle, FORMAT, parseQuantity } from "@honestonions/recipe-schema";
import { expect, it } from "vitest";
import { buildLibrary, expand } from "../src/core/index.ts";
import { renderExpansion } from "../src/render/index.ts";
import { shoppingList } from "../src/scale/index.ts";

const bundle = Bundle.parse({
  format: FORMAT,
  products: [
    { id: "egg", name: "egg", round_to: "1 {egg}" },
    { id: "flour", name: "flour" },
    { id: "batter", name: "batter", conversions: [{ qty: "1 [cup_us]", equals: "240 g" }] },
  ],
  implementations: [
    {
      id: "batter",
      produces: [{ port: "out", product: "batter" }],
      params: { volume: { kind: "scale", default: "1 [cup_us]" } },
      nodes: [
        {
          id: "base",
          kind: "choice",
          default: "blend",
          options: {
            blend: {
              inputs: [
                { product: "egg", qty: "1 {egg}" },
                { product: "flour", qty: "10 g" },
                { product: "water", qty: "1 [tbs_us]", utility: true },
              ],
            },
            ready: { product: "batter", qty: "1 [cup_us]" },
          },
        },
      ],
      outputs: { out: { from: "base" } },
    },
    {
      id: "portion",
      produces: [{ port: "out", product: "batter" }],
      params: {},
      nodes: [
        {
          id: "batch",
          kind: "use",
          product: "batter",
          qty: "120 g",
          measured: "after",
          select: { implementation: "batter" },
        },
      ],
      outputs: { out: { from: "batch" } },
    },
  ],
});
const lib = buildLibrary([bundle]);

it("shops for the rounded egg in a half batch and retains the scaled amount", () => {
  const exp = expand(lib, "batter", { params: { volume: "1/2 [cup_us]" } });
  expect(lib.issues).toEqual([]);
  expect(exp.issues).toEqual([]);
  expect(shoppingList(exp, lib).lines).toMatchObject([
    { product: "egg", totals: ["1 egg"], parts: [{ path: "base:blend", qty: "1 egg" }] },
    { product: "flour", totals: ["5 g"], parts: [{ path: "base:blend", qty: "5 g" }] },
  ]);
  expect(exp.nodes.find((node) => node.path === "base")?.blend).toEqual([
    { product: "egg", qty: parseQuantity("1 {egg}"), exact: parseQuantity("1/2 {egg}") },
    { product: "flour", qty: parseQuantity("5 g") },
  ]);
  expect(renderExpansion(exp, lib)).toContain("base (egg): ½ egg scaled, use 1 egg (½ egg more)");
});

it("carries a parent's approximate conversion through to the blend's shopping amounts", () => {
  const exp = expand(lib, "portion");
  expect(exp.issues).toEqual([]);
  expect(shoppingList(exp).lines.find((line) => line.product === "flour")?.parts).toEqual([
    { path: "batch/base:blend", qty: "about 5 g" },
  ]);
});

it("keeps a single-product choice free of blend ingredients", () => {
  const exp = expand(lib, "batter", { choose: { base: "ready" } });
  expect(exp.issues).toEqual([]);
  expect(exp.nodes.find((node) => node.path === "base")?.blend).toBeUndefined();
  expect(shoppingList(exp).lines).toMatchObject([{ product: "batter", totals: ["1 cup"] }]);
});
