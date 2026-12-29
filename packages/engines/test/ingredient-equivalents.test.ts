import { productId, techniqueId } from "./references.ts";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Bundle, FORMAT, parseQuantity, parseStrictJson } from "@honestonions/recipe-schema";
import { expect, it } from "vitest";
import { buildLibrary, expand } from "../src/core/index.ts";
import { displayEdgeAmount, renderExpansion, renderImplementation, renderShopping } from "../src/render/index.ts";
import { shoppingList } from "../src/scale/index.ts";

const lib = buildLibrary([
  Bundle.parse({
    format: FORMAT,
    products: ["lemon", "salt", "oil", "vinegar", "dressing"].map((id) => ({ id: productId(id), slug: id, name: id })),
    implementations: [
      {
        id: "mix-dressing",
        produces: [{ port: "out", product: productId("dressing") }],
        params: { yield: { kind: "scale", default: "100 g" } },
        nodes: [
          {
            id: "lemon",
            kind: "input",
            product: productId("lemon"),
            qty: "~1 {lemon}",
            measured: "before",
            equivalent: { qty: "2 [tsp_us]", measured: "after" },
          },
          {
            id: "salt",
            kind: "input",
            product: productId("salt"),
            qty: "3 g",
            scaling: "fixed",
            equivalent: { qty: "~1/2 [tsp_us]" },
          },
          { id: "oil", kind: "input", product: productId("oil"), open: true, equivalent: { qty: "2 [tbs_us]" } },
          { id: "acid", kind: "input", product: productId("vinegar"), open: true, equivalent: { qty: "1 [tbs_us]" } },
          { id: "zest", kind: "op", technique: techniqueId("zest"), text: "Zest {lemon}.", in: ["lemon"] },
          {
            id: "mix",
            kind: "op",
            technique: techniqueId("mix"),
            text: "Mix in {salt}, {oil} and {acid}.",
            in: ["zest", "salt", "oil", "acid"],
          },
        ],
        outputs: { out: { from: "mix" } },
      },
      {
        id: "large-batch",
        produces: [{ port: "out", product: productId("dressing") }],
        params: { batches: { kind: "scale", default: "1 {batch}" } },
        nodes: [
          { id: "vinegar", kind: "input", product: productId("vinegar"), qty: "40 g" },
          {
            id: "batch",
            kind: "use",
            product: productId("dressing"),
            qty: "200 g",
            measured: "after",
            select: { implementation: "mix-dressing" },
            bind: { oil: { product: productId("oil"), qty: "60 g" }, acid: { from: "vinegar", qty: "30 g" } },
          },
        ],
        outputs: { out: { from: "batch" } },
      },
    ],
  }),
]);

it("shows the authored equivalents on the card and scales only the linear amounts in the expansion", () => {
  expect(lib.issues).toEqual([]);
  const impl = lib.implementations.get("mix-dressing")!;
  const exp = expand(lib, impl.id, { params: { yield: "200 g" } });
  expect(exp.issues).toEqual([]);
  expect(exp.nodes.find((n) => n.path === "lemon")).toMatchObject({
    qty: parseQuantity("~2 {lemon}"),
    equivalent: parseQuantity("4 [tsp_us]"),
  });
  const text = renderExpansion(exp, lib);
  expect(text).toContain("Zest about 2 lemons (4 tsp after prep).");
  expect(text).toContain("← about 2 lemon (4 tsp after prep)");
  expect(text).toContain("3 g salt (about ½ tsp)");
  const card = renderImplementation(impl, lib);
  expect(card).toContain("about 1 lemon (2 tsp after prep)");
  expect(card).toContain("(open) oil (2 tbsp)");
  expect(renderExpansion(expand(lib, impl.id), lib)).toContain("Zest about 1 lemon (2 tsp after prep).");
  const list = shoppingList(exp, lib);
  expect(list.lines).toMatchObject([
    { product: productId("lemon"), totals: ["2 lemons"], parts: [{ qty: "about 2 lemons" }] },
    { product: productId("salt"), totals: ["3 g"] },
  ]);
  expect(renderShopping(list, lib)).not.toContain("tsp");
});

it("scales a bound open input's equivalent in the child while taking its primary amount from the parent", () => {
  const exp = expand(lib, "large-batch", { params: { batches: "2 {batch}" } });
  expect(exp.issues).toEqual([]);
  const oil = exp.nodes.find((n) => n.path === "batch/oil");
  expect(oil).toMatchObject({
    qty: parseQuantity("120 g"),
    equivalent: parseQuantity("8 [tbs_us]"),
  });
  expect(renderExpansion(exp, lib)).toContain("120 g oil (8 tbsp)");
  expect(displayEdgeAmount(lib, { from: "batch/oil", asNeeded: true }, oil)).toBe("up to 120 g (8 tbsp)");
  expect(shoppingList(exp, lib).lines.find((line) => line.product === productId("oil"))?.totals).toEqual(["120 g"]);
});

it("pairs the parent's measured draw with the open input's equivalent and shops only for the parent", () => {
  const exp = expand(lib, "large-batch", { params: { batches: "2 {batch}" } });
  expect(exp.issues).toEqual([]);
  expect(renderExpansion(exp, lib)).toContain("60 g vinegar (4 tbsp)");
  expect(shoppingList(exp, lib).lines.find((line) => line.product === productId("vinegar"))).toMatchObject({
    totals: ["80 g"],
    parts: [{ path: "vinegar", qty: "80 g" }],
  });
});

it("shows a scaled equivalent even before the ingredient is linked to a step, without shopping for it", () => {
  const library = buildLibrary([
    Bundle.parse({
      format: FORMAT,
      products: [{ id: productId("mint"), slug: "mint", name: "mint" }],
      implementations: [
        {
          id: "herbs",
          maturity: "L1",
          produces: [{ port: "out", product: productId("mint") }],
          params: { bunches: { kind: "scale", default: "1 {bunch}" } },
          nodes: [
            {
              id: "leaves",
              kind: "input",
              product: productId("mint"),
              equivalent: { qty: "1/4 [cup_us]", measured: "before" },
            },
          ],
          outputs: { out: { from: "leaves" } },
        },
      ],
    }),
  ]);
  const exp = expand(library, "herbs", { params: { bunches: "2 {bunch}" } });
  expect(exp.issues).toEqual([]);
  expect(renderExpansion(exp, library)).toContain("½ cup mint before prep");
  expect(shoppingList(exp, library).lines).toMatchObject([
    { product: productId("mint"), totals: [], unquantified: [{ path: "leaves", text: "to taste" }] },
  ]);
});

const seasoning = buildLibrary([
  Bundle.parse({
    format: FORMAT,
    products: [
      { id: productId("basil"), slug: "basil", name: "basil" },
      {
        id: productId("salt-table"),
        slug: "salt-table",
        name: "table salt",
        conversions: [{ qty: "1 {pinch}", equals: "1/16 [tsp_us]" }],
      },
      { id: productId("sauce"), slug: "sauce", name: "sauce" },
    ],
    implementations: [
      {
        id: "sauce",
        produces: [{ port: "out", product: productId("sauce") }],
        params: { batches: { kind: "scale", default: "1 {batch}" } },
        nodes: [
          { id: "basil", kind: "input", product: productId("basil"), equivalent: { qty: "1 [tbs_us]" } },
          {
            id: "salt",
            kind: "input",
            product: productId("salt-table"),
            qty: "1 g",
            equivalent: { qty: "1/2 {pinch}" },
          },
          {
            id: "mix",
            kind: "op",
            technique: techniqueId("mix"),
            text: "Mix {basil} with {salt}.",
            in: ["basil", "salt"],
          },
          { id: "finish", kind: "op", technique: techniqueId("stir"), text: "Stir in {basil}.", in: ["mix", "basil"] },
        ],
        outputs: { out: { from: "finish" } },
      },
    ],
  }),
]);

it("shows a shared input's equivalent once as the source total, leaving both draws unmeasured", () => {
  const exp = expand(seasoning, "sauce");
  expect(exp.issues).toEqual([]);
  const text = renderExpansion(exp, seasoning);
  expect(text).toContain("source equivalents:\n  - 1 tbsp basil total across steps");
  expect(text.match(/1 tbsp/g)).toHaveLength(1);
  expect(text).toContain("Mix basil with");
  expect(text).toContain("← basil,");
  expect(text).toContain("Stir in basil.");
  expect(text).toContain("← mix, basil");
  const basil = exp.nodes.find((n) => n.path === "basil");
  expect(displayEdgeAmount(seasoning, { from: "basil" }, basil)).toBeNull();
  expect(displayEdgeAmount(seasoning, { from: "basil", qty: parseQuantity("1 [tsp_us]") }, basil)).toBe("1 tsp");
});

it("shows the risotto butter equivalent once and keeps the measured draw and remainder separate", () => {
  const dir = join(import.meta.dirname, "../../../fixtures/recipes");
  const library = buildLibrary(
    readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => Bundle.parse(parseStrictJson(readFileSync(join(dir, f), "utf8")))),
  );
  const exp = expand(library, "risotto-corn-pressure-cooker");
  expect(exp.issues).toEqual([]);
  const text = renderExpansion(exp, library);
  expect(text).toContain("6 tbsp unsalted butter (45 g) total across steps");
  expect(text.match(/45 g/g)).toHaveLength(1);
  expect(text).toContain("2 tbsp of the unsalted butter");
  expect(text).toContain("the rest of the unsalted butter");
  expect(text).toContain("← cut_corn.kernels, butter (2 tbsp)");
  expect(text).toContain("← butter (the rest),");
});

it("keeps as-needed limits separate from a quantified input's shared equivalent", () => {
  const library = buildLibrary([
    Bundle.parse({
      format: FORMAT,
      products: [{ id: productId("oil"), slug: "oil", name: "oil" }],
      implementations: [
        {
          id: "warm-oil",
          produces: [{ port: "out", product: productId("oil") }],
          params: { batches: { kind: "scale", default: "1 {batch}" } },
          nodes: [
            { id: "oil", kind: "input", product: productId("oil"), qty: "3 [tsp_us]", equivalent: { qty: "14 g" } },
            {
              id: "warm",
              kind: "op",
              technique: techniqueId("heat"),
              text: "Warm {oil}.",
              in: [{ from: "oil", qty: "1 [tsp_us]", as_needed: true }],
            },
            {
              id: "add",
              kind: "op",
              technique: techniqueId("stir"),
              text: "Add {oil}.",
              in: ["warm", { from: "oil", as_needed: true }],
            },
          ],
          outputs: { out: { from: "add" } },
        },
      ],
    }),
  ]);
  const exp = expand(library, "warm-oil");
  expect(exp.issues).toEqual([]);
  const text = renderExpansion(exp, library);
  expect(text).toContain("3 tsp oil (14 g) total across steps");
  expect(text.match(/14 g/g)).toHaveLength(1);
  expect(text).toContain("Warm up to 1 tsp of the oil.");
  expect(text).toContain("← oil (1 tsp, as needed)");
  expect(text).toContain("Add up to 3 tsp oil.");
  expect(text).toContain("← warm, up to 3 tsp oil");
});

it("uses the Product's pinch display for equivalents while keeping the scaled measure exact", () => {
  expect(seasoning.issues).toEqual([]);
  const impl = seasoning.implementations.get("sauce")!;
  expect(renderImplementation(impl, seasoning)).toContain("1 g table salt (1 pinch)");
  const base = expand(seasoning, impl.id);
  expect(renderExpansion(base, seasoning)).toContain("1 g table salt (1 pinch)");
  expect(base.nodes.find((n) => n.path === "salt")?.equivalent).toEqual(parseQuantity("1/2 {pinch}"));
  const exp = expand(seasoning, impl.id, { params: { batches: "8 {batch}" } });
  expect(renderExpansion(exp, seasoning)).toContain("8 g table salt (about ¼ tsp)");
  expect(exp.nodes.find((n) => n.path === "salt")?.equivalent).toEqual(parseQuantity("4 {pinch}"));
});
