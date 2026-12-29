import { productId } from "./references.ts";
import { Bundle, FORMAT, convertQuantity, parseQuantity } from "@honestonions/recipe-schema";
import { describe, expect, it } from "vitest";
import { buildLibrary, conversionsOf, expand } from "../src/core/index.ts";

const cup = "1 [cup_us]";
const densities = [
  { state: { cut: "chopped", doneness: "sweated" }, qty: cup, equals: "130 g" },
  { state: { cut: "chopped" }, qty: cup, equals: "160 g" },
  { state: { cut: "minced" }, qty: cup, equals: "180 g" },
];
const facts = new Map([[productId("onion"), densities]]);
const onion = {
  id: productId("onion"),
  slug: "onion",
  name: "Onion",
  state: { cut: { values: ["diced", "chopped", "minced"] }, doneness: { values: ["raw", "sweated"] } },
  conversions: [{ qty: cup, equals: "150 g" }],
};

const yellow = { id: productId("yellow"), slug: "yellow", name: "Yellow onion", is_a: [productId("onion")] };

function meal(
  cut?: string | string[],
  options: { override?: boolean; noDefault?: boolean; fixed?: boolean; subtype?: boolean; step?: string } = {},
) {
  const bundle = Bundle.parse({
    format: FORMAT,
    products: [{ ...onion, conversions: options.noDefault ? [] : onion.conversions }, yellow],
    implementations: [
      {
        id: "prep",
        produces: options.subtype
          ? [{ port: "out", product: productId("yellow") }]
          : [{ port: "out", product: productId("onion"), state: { cut: options.fixed ? "minced" : "$finish" } }],
        params: {
          mass: { kind: "scale", default: "100 g" },
          ...(!options.fixed && { finish: { kind: "state", of: `${productId("onion")}.cut`, default: "chopped" } }),
        },
        nodes: [{ id: "raw", kind: "input", product: productId("onion"), qty: "100 g" }],
        outputs: { out: { from: "raw", conversions: options.override ? [{ qty: cup, equals: "170 g" }] : [] } },
      },
      {
        id: "meal",
        produces: [{ port: "out", product: productId("onion") }],
        params: {},
        nodes: [
          {
            id: "onions",
            kind: "use",
            product: productId("onion"),
            qty: cup,
            measured: "after",
            step: options.step,
            state: cut ? { cut } : {},
            select: { implementation: "prep" },
          },
        ],
        outputs: { out: { from: "onions" } },
      },
    ],
  });
  const lib = buildLibrary([bundle], facts);
  expect(lib.issues).toEqual([]);
  return expand(lib, "meal");
}

describe("Product state conversions", () => {
  it.each([
    ["chopped", "~160 g"],
    ["minced", "~180 g"],
    ["diced", "~150 g"],
  ])("uses the measured cut for %s onion, falling back to the Product default", (cut, weight) => {
    const exp = meal(cut);
    expect(exp.issues).toEqual([]);
    expect(exp.nodes[0]?.qty).toEqual(parseQuantity(weight));
  });

  it("uses only the made state, including a child's default or fixed output", () => {
    expect(meal(["minced", "chopped"]).nodes[0]?.qty).toEqual(parseQuantity("~160 g"));
    expect(meal().nodes[0]?.qty).toEqual(parseQuantity("~160 g"));
    expect(meal(undefined, { fixed: true }).nodes[0]?.qty).toEqual(parseQuantity("~180 g"));
  });

  it("uses a parent Product state param when the child makes a subtype", () => {
    const exp = meal("minced", { subtype: true });
    expect(exp.issues).toEqual([]);
    expect(exp.nodes[0]?.qty).toEqual(parseQuantity("~180 g"));
  });

  it("accepts diced yellow onion for chopped onion only when the parent lists both cuts", () => {
    // Yellow onion is a subtype. Diced comes first in the Product's order, but cut has no hierarchy.
    const chopped = meal("chopped", { subtype: true });
    const either = meal(["chopped", "diced"], { subtype: true });
    expect(chopped.selections[0]).toMatchObject({ state: { cut: "chopped" }, problems: [] });
    expect(either.selections[0]).toMatchObject({ state: { cut: "diced" }, problems: [] });
    expect(chopped.nodes[0]?.qty).toEqual(parseQuantity("~160 g"));
    expect(either.nodes[0]?.qty).toEqual(parseQuantity("~150 g"));
  });

  it("uses an explicit output conversion ahead of even a matching Product fact", () => {
    expect(meal("minced", { override: true }).nodes[0]?.qty).toEqual(parseQuantity("~170 g"));
  });

  it("keeps a demand unresolved when no conversion applies", () => {
    expect(meal("diced", { noDefault: true }).issues).toEqual([
      "onions: prep: demand 1 [cup_us] not comparable with mass 100 g",
    ]);
  });

  it("uses the same density for a step and the surplus", () => {
    expect(meal("minced", { step: "100 g" }).selections[0]?.surplus).toEqual(parseQuantity("~1/9 [cup_us]"));
  });

  it("reports invalid reference data and keeps it out of conversions", () => {
    const bundle = Bundle.parse({ format: FORMAT, products: [onion], implementations: [] });
    const lib = buildLibrary(
      [bundle],
      new Map([
        [productId("garlic"), densities],
        [
          productId("onion"),
          [
            { state: { cut: "unlisted" }, qty: cup, equals: "180 g" },
            { state: { cut: "minced" }, qty: cup, equals: "some" },
          ],
        ],
      ]),
    );
    expect(lib.issues).toEqual([
      `state conversions: unknown product ${productId("garlic")}`,
      "product onion: invalid state in conversion 1",
      "product onion: invalid quantity in state conversion 2",
    ]);
    expect(conversionsOf(lib, productId("onion"), { cut: "minced" })).toEqual(onion.conversions);
  });

  it("inherits facts, requiring every dimension to match, and takes the first applicable fact", () => {
    const bundle = Bundle.parse({
      format: FORMAT,
      products: [onion, yellow],
      implementations: [],
    });
    const lib = buildLibrary([bundle], facts);
    const weight = (state: Record<string, string>) =>
      convertQuantity(parseQuantity(cup), parseQuantity("1 g"), conversionsOf(lib, productId("yellow"), state));
    expect(weight({})).toEqual(parseQuantity("~150 g"));
    expect(weight({ cut: "chopped" })).toEqual(parseQuantity("~160 g"));
    expect(weight({ cut: "chopped", doneness: "sweated" })).toEqual(parseQuantity("~130 g"));
  });
});
