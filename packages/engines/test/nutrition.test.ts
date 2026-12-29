import { productId, techniqueId } from "./references.ts";
import { describe, expect, it } from "vitest";
import { type Quantity, type Rational, Bundle, FORMAT, ZERO, parseQuantity, rat } from "@honestonions/recipe-schema";
import { buildLibrary, expand } from "../src/core/index.ts";
import { type NutritionFacts, nutrition, shoppingList } from "../src/scale/index.ts";

function protein(amount: Rational): ReadonlyMap<string, Rational> {
  return new Map([["protein_g", amount]]);
}

function exact(amount: Rational) {
  return { lo: amount, hi: amount, approx: false };
}

const facts: NutritionFacts = new Map([
  [productId("grain"), protein(rat(8))],
  [productId("bean"), protein(rat(20))],
  [productId("water"), protein(ZERO)],
]);

const bundle = Bundle.parse({
  format: FORMAT,
  products: [
    { id: productId("grain"), slug: "grain", name: "Grain", purchase_units: ["kg"] },
    { id: productId("bean"), slug: "bean", name: "Bean" },
    { id: productId("water"), slug: "water", name: "Water" },
    { id: productId("paste"), slug: "paste", name: "Paste" },
    { id: productId("meal"), slug: "meal", name: "Meal", conversions: [{ qty: "1 {serving}", equals: "100 g" }] },
  ],
  implementations: [
    {
      id: "make-paste",
      produces: [{ port: "out", product: productId("paste") }],
      params: {
        amount: { kind: "scale", default: "100 g" },
      },
      nodes: [{ id: "grain", kind: "input", product: productId("grain"), qty: "$amount" }],
      outputs: { out: { from: "grain" } },
    },
    {
      id: "make-meal",
      produces: [{ port: "out", product: productId("meal") }],
      params: {
        servings: { kind: "scale", default: "2 {serving}" },
      },
      nodes: [
        {
          id: "base",
          kind: "choice",
          default: "",
          options: {
            "": { product: productId("grain"), qty: "25 g" },
            beans: { product: productId("bean"), qty: "50 g" },
          },
        },
        {
          id: "first",
          kind: "use",
          product: productId("paste"),
          measured: "after",
          qty: "25 g",
          select: { implementation: "make-paste" },
        },
        {
          id: "second",
          kind: "use",
          product: productId("paste"),
          measured: "after",
          qty: "75 g",
          select: { implementation: "make-paste" },
        },
        {
          id: "extra",
          kind: "input",
          product: productId("bean"),
          qty: "100 g",
          optional: true,
        },
        {
          id: "mix",
          kind: "op",
          technique: techniqueId("mix"),
          text: "Mix.",
          in: ["base", "first", "second", "extra"],
        },
      ],
      outputs: { out: { from: "mix" } },
    },
  ],
});

const lib = buildLibrary([bundle]);

describe("nutrition from selected ingredients", () => {
  it.each([
    { servings: "2 {serving}", count: 2, total: 10 },
    { servings: "4 {serving}", count: 4, total: 20 },
  ])("computes exact totals for $servings", ({ servings, count, total }) => {
    expect(lib.issues).toEqual([]);
    const exp = expand(lib, "make-meal", { params: { servings } });
    expect(exp.issues).toEqual([]);

    const result = nutrition(exp, lib, facts);
    expect(result.complete).toBe(true);
    expect(result.gaps).toEqual([]);
    expect(result.issues).toEqual([]);
    expect(result.servings).toEqual(rat(count));
    expect(result.totals.get("protein_g")).toEqual(exact(rat(total)));
    expect(result.perServing?.get("protein_g")).toEqual(exact(rat(5)));
  });

  it("counts the shared batch's ingredients once and ignores its portion nodes", () => {
    const exp = expand(lib, "make-meal");
    expect(exp.issues).toEqual([]);
    expect(exp.batches).toHaveLength(1);
    expect(exp.batches[0]?.members).toHaveLength(2);

    // Even a mapping for the intermediate Product must add nothing.
    const withPaste = new Map(facts);
    withPaste.set(productId("paste"), protein(rat(100)));

    const result = nutrition(exp, lib, withPaste);
    expect(result.totals.get("protein_g")).toEqual(exact(rat(10)));
    expect(result.gaps).toEqual([]);
  });

  it("gives the same total when the cook makes the two batches separately", () => {
    const exp = expand(lib, "make-meal", {
      choose: { "batch:make-paste": "separate" },
    });
    expect(exp.issues).toEqual([]);
    expect(exp.batches).toEqual([]);
    expect(nutrition(exp, lib, facts).totals.get("protein_g")).toEqual(exact(rat(10)));
  });

  it("replaces the default choice instead of adding both options", () => {
    const exp = expand(lib, "make-meal", { choose: { base: "beans" } });
    expect(exp.issues).toEqual([]);

    const result = nutrition(exp, lib, facts);
    // 100 g grain contributes 8 g. The chosen 50 g beans contributes 10 g.
    expect(result.totals.get("protein_g")).toEqual(exact(rat(18)));
    expect(result.perServing?.get("protein_g")).toEqual(exact(rat(9)));
    expect(result.complete).toBe(true);
  });

  it("counts an optional ingredient only when included", () => {
    const omitted = expand(lib, "make-meal");
    const included = expand(lib, "make-meal", { includeOptional: true });

    expect(omitted.dropped).toMatchObject([{ path: "extra", reason: "optional" }]);
    expect(included.issues).toEqual([]);
    expect(nutrition(omitted, lib, facts).totals.get("protein_g")).toEqual(exact(rat(10)));
    expect(nutrition(included, lib, facts).totals.get("protein_g")).toEqual(exact(rat(30)));
  });

  it("uses 125 g of grain even when the shopping list buys a kilogram", () => {
    const exp = expand(lib, "make-meal");
    const grain = shoppingList(exp, lib).lines.find((line) => line.product === productId("grain"));
    expect(grain?.totals[0]).toMatch(/^1 kg /);
    expect(nutrition(exp, lib, facts).totals.get("protein_g")).toEqual(exact(rat(10)));
  });

  it("does not require a mapping for an omitted or unselected Product", () => {
    const grainOnly: NutritionFacts = new Map([[productId("grain"), protein(rat(8))]]);
    const result = nutrition(expand(lib, "make-meal"), lib, grainOnly);
    expect(result.complete).toBe(true);
    expect(result.gaps).toEqual([]);
    expect(result.totals.get("protein_g")).toEqual(exact(rat(10)));
  });
});

/** A synthetic single-ingredient recipe with no declared serving yield. */
function single(product: string, conversions: readonly unknown[] = []) {
  const library = buildLibrary([
    Bundle.parse({
      format: FORMAT,
      products: [
        {
          id: productId(product),
          slug: product,
          name: "Ingredient",
          ...(conversions.length ? { conversions } : {}),
        },
        { id: productId("dish"), slug: "dish", name: "Dish" },
      ],
      implementations: [
        {
          id: "make-dish",
          produces: [{ port: "out", product: productId("dish") }],
          params: {},
          nodes: [{ id: "part", kind: "input", product: productId(product), qty: "100 g" }],
          outputs: { out: { from: "part" } },
        },
      ],
    }),
  ]);

  const exp = expand(library, "make-dish");
  expect(library.issues).toEqual([]);
  expect(exp.issues).toEqual([]);

  // Supply parsed terms directly so these tests do not assume a separator
  // for multi-term quantity strings.
  function estimate(qty: Quantity | undefined, table: NutritionFacts = facts) {
    const nodes = exp.nodes.map(({ qty: _qty, ...node }) => ({
      ...node,
      ...(qty === undefined ? {} : { qty }),
    }));
    return nutrition({ ...exp, nodes }, library, table);
  }

  return estimate;
}

function terms(...amounts: string[]): Quantity {
  return { terms: amounts.flatMap((amount) => parseQuantity(amount).terms) };
}

describe("nutrition quantity bounds", () => {
  it("adds every mass term in grams before applying the nutrient fact", () => {
    const result = single("grain")(terms("1/10 kg", "25 g", "1/2 g"));
    expect(result.totals.get("protein_g")).toEqual(exact(rat(251, 25)));
    expect(result.complete).toBe(true);
    expect(result.servings).toBeUndefined();
    expect(result.perServing).toBeUndefined();
  });

  it("preserves both ends of summed ranges, including a zero lower bound", () => {
    const result = single("grain")(terms("0-1/10 kg", "25-50 g"));
    expect(result.totals.get("protein_g")).toEqual({
      lo: rat(2),
      hi: rat(12),
      approx: false,
    });
    expect(result.complete).toBe(true);
  });

  it("does not silently discard an unconvertible term of a portion", () => {
    const result = single("grain")(terms("100 g", "1 {scoop}"));
    expect(result.complete).toBe(false);
    expect(result.totals.has("protein_g")).toBe(false);
    expect(result.gaps).toEqual([{ path: "part", product: productId("grain"), reason: "unknown-portion" }]);
  });

  it("divides both ends of a range by the serving yield", () => {
    const exp = expand(lib, "make-meal");
    const nodes = exp.nodes.map((node) => (node.path === "base" ? { ...node, qty: parseQuantity("0-25 g") } : node));
    const result = nutrition({ ...exp, nodes }, lib, facts);

    expect(result.totals.get("protein_g")).toEqual({
      lo: rat(8),
      hi: rat(10),
      approx: false,
    });
    expect(result.perServing?.get("protein_g")).toEqual({
      lo: rat(4),
      hi: rat(5),
      approx: false,
    });
  });
});

describe("nutrition coverage", () => {
  it("reports requested nutrients absent from every selected Product, including mapped foods with no facts", () => {
    const exp = expand(lib, "make-meal");
    const table = new Map(facts);
    for (const row of [protein(rat(8)), new Map<string, Rational>()]) {
      table.set(productId("grain"), row);
      const result = nutrition(exp, lib, table, ["sodium_mg"]);
      expect(result.complete).toBe(false);
      expect(result.totals.has("sodium_mg")).toBe(false);
      expect(result.gaps).toContainEqual({
        path: "base:",
        product: productId("grain"),
        reason: "missing-nutrient",
        nutrient: "sodium_mg",
      });
    }
  });

  it("distinguishes a measured zero from an unknown contribution", () => {
    const zero = single("water")(parseQuantity("100 g"));
    expect(zero.complete).toBe(true);
    expect(zero.totals.get("protein_g")).toEqual(exact(ZERO));

    const missing = single("unmapped")(parseQuantity("100 g"));
    expect(missing.complete).toBe(false);
    expect(missing.totals.size).toBe(0);
    expect(missing.gaps).toEqual([{ path: "part", product: productId("unmapped"), reason: "unmapped-product" }]);
  });

  it("reports an unquantified ingredient without assigning it zero", () => {
    const result = single("grain")(undefined);
    expect(result.complete).toBe(false);
    expect(result.totals.size).toBe(0);
    expect(result.gaps).toEqual([{ path: "part", product: productId("grain"), reason: "unknown-portion" }]);
  });

  it("retains known contributions when another selected Product is unmapped", () => {
    const exp = expand(lib, "make-meal", { choose: { base: "beans" } });
    const grainOnly: NutritionFacts = new Map([[productId("grain"), protein(rat(8))]]);
    const result = nutrition(exp, lib, grainOnly);

    expect(result.complete).toBe(false);
    expect(result.totals.get("protein_g")).toEqual(exact(rat(8)));
    expect(result.perServing?.get("protein_g")).toEqual(exact(rat(4)));
    expect(result.gaps).toEqual([{ path: "base:beans", product: productId("bean"), reason: "unmapped-product" }]);
  });

  it("distinguishes a missing nutrient fact from a supplied zero", () => {
    const exp = expand(lib, "make-meal", { choose: { base: "beans" } });
    const table = new Map(facts);
    table.set(
      productId("grain"),
      new Map([
        ["protein_g", rat(8)],
        ["sodium_mg", ZERO],
      ]),
    );

    const result = nutrition(exp, lib, table);
    expect(result.complete).toBe(false);
    expect(result.totals.get("sodium_mg")).toEqual(exact(ZERO));
    expect(result.gaps).toEqual([
      {
        path: "base:beans",
        product: productId("bean"),
        reason: "missing-nutrient",
        nutrient: "sodium_mg",
      },
    ]);
  });

  it("does not present an expansion with issues as complete", () => {
    const exp = expand(lib, "make-meal");
    const result = nutrition({ ...exp, issues: ["base: unknown option"] }, lib, facts);
    expect(result.complete).toBe(false);
    expect(result.issues).toEqual(["base: unknown option"]);
  });
});

// The supplied evidence omits the conversion-fact schema.
// This helper assumes its quantity fields are named from and to.
// Confirm those field names against the existing schema before integration.
function scoop(grams: string) {
  return { qty: "1 {scoop}", equals: grams };
}

describe("nutrition from Product conversion facts", () => {
  it("uses a Product-specific portion and preserves approximation", () => {
    const result = single("grain", [scoop("25 g")])(parseQuantity("2 {scoop}"));
    expect(result.complete).toBe(true);
    expect(result.totals.get("protein_g")).toEqual({
      lo: rat(4),
      hi: rat(4),
      approx: true,
    });
  });

  it("combines directly measured mass and converted range terms", () => {
    const result = single("grain", [scoop("25 g")])(terms("25 g", "0-3 {scoop}"));
    expect(result.complete).toBe(true);
    expect(result.totals.get("protein_g")).toEqual({
      lo: rat(2),
      hi: rat(8),
      approx: true,
    });
  });

  it.each([
    ["25 g", "50 g"],
    ["50 g", "25 g"],
  ])("rejects conflicting portions of %s and %s in either order", (first, second) => {
    const result = single("grain", [scoop(first), scoop(second)])(parseQuantity("1 {scoop}"));
    expect(result.complete).toBe(false);
    expect(result.totals.size).toBe(0);
    expect(result.gaps).toEqual([{ path: "part", product: productId("grain"), reason: "ambiguous-conversion" }]);
  });

  it("detects conflicting upper bounds even when both lower bounds are zero", () => {
    const result = single("grain", [scoop("25 g"), scoop("50 g")])(parseQuantity("0-2 {scoop}"));
    expect(result.complete).toBe(false);
    expect(result.gaps).toEqual([{ path: "part", product: productId("grain"), reason: "ambiguous-conversion" }]);
  });

  it("recognizes competing two-fact conversions when no direct fact resolves the portion", () => {
    const facts = [
      scoop("2 {portion}"),
      { qty: "1 {portion}", equals: "10 g" },
      { qty: "1 {portion}", equals: "20 g" },
    ];
    const q = parseQuantity("1 {scoop}");
    expect(single("grain", facts)(q).gaps).toEqual([
      { path: "part", product: productId("grain"), reason: "ambiguous-conversion" },
    ]);
    expect(single("grain", [...facts, scoop("25 g")])(q).totals.get("protein_g")?.lo).toEqual(rat(2));
  });

  it("does not let conflicting scoop facts invalidate a measured mass", () => {
    const result = single("grain", [scoop("25 g"), scoop("50 g")])(parseQuantity("100 g"));
    expect(result.complete).toBe(true);
    expect(result.totals.get("protein_g")).toEqual(exact(rat(8)));
  });
});

describe("prepared amounts that cannot be allocated to servings", () => {
  it.each([true, false])("keeps surplus out of per-serving estimates (shared batch: %s)", (shared) => {
    const stepped = buildLibrary([
      Bundle.parse({
        ...bundle,
        implementations: bundle.implementations.map((impl) =>
          impl.id !== "make-paste"
            ? impl
            : {
                ...impl,
                params: { amount: { kind: "scale", default: "200 g", step: "200 g" } },
              },
        ),
      }),
    ]);
    const exp = expand(stepped, "make-meal", shared ? {} : { choose: { "batch:make-paste": "separate" } });
    expect(exp.issues).toEqual([]);
    expect(exp.selections.filter((s) => s.surplus)).toHaveLength(shared ? 1 : 2);
    const result = nutrition(exp, stepped, facts);
    // 25 g directly, plus one or two 200 g batches. Only 100 g of paste goes into the meal.
    expect(result.totals.get("protein_g")).toEqual(exact(rat(shared ? 18 : 34)));
    expect(result.perServing).toBeUndefined();
    expect(result.prepared).toBe("surplus");
  });
});

it.each(["discard", "multiple-outputs"] as const)("avoids assigning a %s portion to the servings", (reason) => {
  const discard = reason === "discard";
  const library = buildLibrary([
    Bundle.parse({
      ...bundle,
      implementations: [
        {
          id: "portion",
          params: { servings: { kind: "scale", default: "2 {serving}" } },
          produces: [
            { port: "out", product: productId("meal") },
            ...(discard ? [] : [{ port: "rest", product: productId("grain") }]),
          ],
          nodes: [
            { id: "part", kind: "input", product: productId("grain"), qty: "100 g" },
            { id: "mix", kind: "op", technique: techniqueId("mix"), text: "Mix.", in: [{ from: "part", qty: "50 %" }] },
            ...(discard ? [{ id: "remove", kind: "discard", in: [{ from: "part", qty: "remainder" }] }] : []),
          ],
          outputs: { out: { from: "mix" }, ...(discard ? {} : { rest: { from: "part" } }) },
        },
      ],
    }),
  ]);
  const exp = expand(library, "portion");
  expect(exp.issues).toEqual([]);
  const result = nutrition(exp, library, facts);
  expect(result.prepared).toBe(reason);
  expect(result.perServing).toBeUndefined();
  expect(result.totals.get("protein_g")).toEqual(exact(rat(8)));
});
