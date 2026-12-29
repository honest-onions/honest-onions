import { productId, techniqueId } from "./references.ts";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Bundle, FORMAT, parseQuantity, parseStrictJson } from "@honestonions/recipe-schema";
import { buildLibrary, expand } from "../src/core/index.ts";
import { shoppingList, shoppingListForCooks } from "../src/scale/index.ts";

const dir = join(import.meta.dirname, "../../../fixtures/recipes");
const lib = buildLibrary(
  readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => Bundle.parse(parseStrictJson(readFileSync(join(dir, f), "utf8")))),
);

const totals = (root: string, product: string) =>
  shoppingList(expand(lib, root), lib).lines.find((line) => line.product === productId(product))?.totals;

function buy(product: string, amounts: string[], onHand: string[] = []) {
  const inputs = amounts.map((qty, i) => ({ id: "part" + String(i), kind: "input", product: productId(product), qty }));
  const bundle = Bundle.parse({
    format: FORMAT,
    products: [lib.products.get(productId(product)), { id: productId("mix"), slug: "mix", name: "Mix" }],
    implementations: [
      {
        id: "mix-it",
        produces: [{ port: "out", product: productId("mix") }],
        params: {},
        nodes: [
          ...inputs,
          { id: "combine", kind: "op", technique: techniqueId("mix"), text: "Mix.", in: inputs.map((i) => i.id) },
        ],
        outputs: { out: { from: "combine" } },
      },
    ],
  });
  const store = buildLibrary([bundle]);
  const exp = expand(store, "mix-it");
  expect(store.issues).toEqual([]);
  expect(exp.issues).toEqual([]);
  return shoppingListForCooks(
    [{ cook: "home", exp }],
    store,
    onHand.map((q) => ({ product: productId(product), qty: parseQuantity(q) })),
  ).list.lines[0];
}

describe("US staple packages (#42)", () => {
  it("keeps a small need in ounces, independent of the bag size", () => {
    expect(buy("sugar-granulated", ["1/4 [oz_av]"])).toMatchObject({
      totals: ["1 × 4 lb bag (need ¼ oz)"],
      surplus: "63¾ oz",
    });
    expect(buy("sugar-granulated", ["1/32 [oz_av]"])?.totals).toEqual(["1 × 4 lb bag (need 1/32 oz)"]);
  });
  it("sums the inputs, deducts available stock and only then rounds to whole packages", () => {
    expect(buy("flour-all-purpose", ["3 [lb_av]", "3 [lb_av]"], ["16 [oz_av]"])).toEqual({
      product: productId("flour-all-purpose"),
      totals: ["1 × 5 lb bag (need 5 lb)"],
      parts: [
        { path: "part0", qty: "3 lb" },
        { path: "part1", qty: "3 lb" },
      ],
      unquantified: [],
    });
    expect(buy("flour-all-purpose", ["6 [lb_av]"], ["1 [cup_us]"])?.totals).toEqual(["2 × 5 lb bag (need 6 lb)"]);
    expect(buy("flour-all-purpose", ["5 [lb_av]", "1 [cup_us]"], ["1 {bag}"])?.totals).toEqual(["1 cup"]);
    expect(buy("egg", ["2 {egg}", "3"], ["4 {egg}"])?.totals).toEqual(["1 dozen (need about 1 egg)"]);
    expect(buy("egg", ["5"])?.totals).toEqual(["1 dozen (need 5 eggs)"]);
    expect(buy("egg", ["2 {egg}"])?.totals).toEqual(["1 dozen (need 2 eggs)"]);
    expect(buy("egg", ["14 {egg}"], ["2 {egg}"])?.totals).toEqual(["1 dozen (need 12 eggs)"]);
    expect(buy("egg", ["2 {egg}"], ["3 {egg}"])?.totals).toEqual([]);
    expect(buy("egg", ["11-13 {egg}"])?.totals).toEqual(["2 dozen (need 11–13 eggs)"]);
    expect(buy("egg", ["11-13 {egg}"])?.surplus).toBe("11 eggs");
  });
});

describe("purchase units for cream, milk, and stock (#42)", () => {
  it("buys the fall dinner's cream by the cup", () => {
    expect(totals("menu-fall-dinner", "heavy-cream")).toEqual(["3 cups (need about 2⅝)"]);
  });

  it("buys milk by the quart, and cream given by weight by the cup", () => {
    expect(totals("poutine-modern", "milk-whole")).toEqual(["1 qt (need about ⅓)"]);
    expect(totals("celery-root-puree-alinea", "heavy-cream")).toEqual(["3 cups (need about 2⅛)"]);
  });

  it("buys stock by the carton, including a low-sodium subtype", () => {
    expect(totals("jollof-chicken-thighs", "stock-chicken")).toEqual(["1 carton (need about ½)"]);
    expect(totals("soup-roasted-broccoli-buttermilk", "stock-chicken-low-sodium")).toEqual([
      "2 cartons (need about 1½)",
    ]);
  });
});
