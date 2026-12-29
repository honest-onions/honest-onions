import { productId } from "./references.ts";
import { Bundle, FORMAT, implementationId, parseQuantity } from "@honestonions/recipe-schema";
import { expect, it } from "vitest";
import { buildLibrary, expand, roundToCount } from "../src/core/index.ts";
import { renderExpansion } from "../src/render/index.ts";
import { shoppingList } from "../src/scale/index.ts";

const egg = { product: productId("egg"), qty: "1 {egg}" };
const flour = { product: productId("flour"), qty: "10 g" };
const water = { product: productId("water"), qty: "1 [tbs_us]", utility: true };
const half = { params: { volume: "1/2 [cup_us]" } };

const blend = (inputs: (typeof egg)[]) => ({
  id: "base",
  kind: "choice",
  default: "blend",
  options: { blend: { inputs }, ready: { product: productId("batter"), qty: "1 [cup_us]" } },
});

function library(base = blend([flour, water, egg]), roundTo = "1 {egg}") {
  const bundle = Bundle.parse({
    format: FORMAT,
    products: [
      { id: productId("egg"), slug: "egg", name: "egg", round_to: roundTo },
      { id: productId("yolk"), slug: "yolk", name: "yolk", is_a: [productId("egg")] },
      { id: productId("flour"), slug: "flour", name: "flour" },
      {
        id: productId("batter"),
        slug: "batter",
        name: "batter",
        conversions: [{ qty: "1 [cup_us]", equals: "240 g" }],
      },
    ],
    implementations: [
      {
        id: "batter",
        produces: [{ port: "out", product: productId("batter") }],
        params: { volume: { kind: "scale", default: "1 [cup_us]" } },
        nodes: [base],
        outputs: { out: { from: "base" } },
      },
      {
        id: "portion",
        produces: [{ port: "out", product: productId("batter") }],
        params: {},
        nodes: [
          {
            id: "batch",
            kind: "use",
            product: productId("batter"),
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
  expect(lib.issues).toEqual([]);
  return lib;
}

it("shops for the rounded egg in a half batch and retains the scaled amount", () => {
  const lib = library();
  const exp = expand(lib, "batter", half);
  expect(exp.issues).toEqual([]);
  expect(shoppingList(exp, lib).lines).toMatchObject([
    { product: productId("egg"), totals: ["1 egg"], parts: [{ path: "base:blend", qty: "1 egg" }] },
    { product: productId("flour"), totals: ["5 g"], parts: [{ path: "base:blend", qty: "5 g" }] },
  ]);
  expect(exp.nodes.find((node) => node.path === "base")?.blend).toEqual([
    { product: productId("egg"), qty: parseQuantity("1 {egg}"), exact: parseQuantity("1/2 {egg}") },
    { product: productId("flour"), qty: parseQuantity("5 g") },
  ]);
  expect(renderExpansion(exp, lib)).toContain("base (egg): ½ egg scaled, use 1 egg (½ egg more)");
});

it("carries a parent's approximate conversion through to the blend's shopping amounts", () => {
  const exp = expand(library(), "portion");
  expect(exp.issues).toEqual([]);
  expect(shoppingList(exp).lines.find((line) => line.product === productId("flour"))?.parts).toEqual([
    { path: "batch/base:blend", qty: "about 5 g" },
  ]);
});

it("keeps a single-product choice free of blend ingredients", () => {
  const exp = expand(library(), "batter", { choose: { base: "ready" } });
  expect(exp.issues).toEqual([]);
  expect(exp.nodes.find((node) => node.path === "base")?.blend).toBeUndefined();
  expect(shoppingList(exp).lines).toMatchObject([{ product: productId("batter"), totals: ["1 cup"] }]);
});

it("shops for the same named choice whether its empty input set is written or omitted", () => {
  const base = blend([egg]);
  const ready = { ...base.options.ready, inputs: [] };
  const written = library({ ...base, options: { ...base.options, ready } });
  const omitted = library(base);
  const id = (lib: typeof written) => implementationId(FORMAT, lib.implementations.get("batter")!);
  expect(id(written)).toBe(id(omitted));
  const options = { ...half, choose: { base: "ready" } };
  const exp = expand(written, "batter", options);
  expect(exp.nodes.find((node) => node.path === "base")?.blend).toBeUndefined();
  expect(shoppingList(exp)).toEqual(shoppingList(expand(omitted, "batter", options)));
  expect(shoppingList(exp).lines).toMatchObject([{ product: productId("batter"), totals: ["1 cup (need ½)"] }]);
});

it("does not shop for a blend's name when all its components are utilities", () => {
  const base = blend([water]);
  const named = { ...base.options.blend, product: productId("batter"), qty: "1 [cup_us]" };
  const lib = library({ ...base, options: { ...base.options, blend: named } });
  const exp = expand(lib, "batter");
  expect(exp.nodes.find((node) => node.path === "base")?.blend).toEqual([]);
  expect(shoppingList(exp).lines).toEqual([]);
});

it("prints the same count adjustments when a blend's inputs are reversed", () => {
  const inputs = [{ product: productId("yolk"), qty: "1 {egg}" }, egg, { product: productId("egg"), qty: "3 {egg}" }];
  const first = library(blend(inputs));
  const second = library(blend(inputs.toReversed()));
  const id = (lib: typeof first) => implementationId(FORMAT, lib.implementations.get("batter")!);
  expect(id(first)).toBe(id(second));
  const render = (lib: typeof first) => renderExpansion(expand(lib, "batter", half), lib);
  const text = render(first);
  expect(text).toContain("base (egg): ½ egg scaled, use 1 egg");
  expect(text).toContain("base (yolk): ½ egg scaled, use 1 egg");
  expect(render(second)).toBe(text);
});

it("reports an adjustment to just the upper end of a blend's egg range", () => {
  const lib = library(blend([{ product: productId("egg"), qty: "2-3 {egg}" }, flour]));
  const exp = expand(lib, "batter", half);
  expect(renderExpansion(exp, lib)).toContain(
    "base (egg): 1–1½ eggs scaled, use 1–2 eggs (lower end unchanged, upper end ½ egg more)",
  );
  expect(shoppingList(exp, lib).lines.find((line) => line.product === productId("egg"))?.totals).toEqual([
    "2 eggs (need 1–2)",
  ]);
});

it("reports both changes when rounding collapses a range to one count", () => {
  const lib = library(blend([{ product: productId("egg"), qty: "3/2-5/2 {egg}" }, flour]));
  expect(renderExpansion(expand(lib, "batter", half), lib)).toContain(
    "base (egg): ¾–1¼ eggs scaled, use 1 egg (lower end ¼ egg more, upper end ¼ egg less)",
  );
});

it("leaves a scaled count alone when the Product's rounding multiple is zero", () => {
  const lib = library(blend([egg, flour]), "0 {egg}");
  const amount = parseQuantity("1/2 {egg}");
  expect(roundToCount(lib, productId("egg"), amount)).toBe(amount);
});
