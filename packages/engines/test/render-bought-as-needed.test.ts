import { productId, techniqueId } from "./references.ts";
import { describe, expect, it } from "vitest";
import { Bundle, FORMAT } from "@honestonions/recipe-schema";
import { buildLibrary, expand } from "../src/core/index.ts";
import { renderExpansion } from "../src/render/index.ts";
import { shoppingList } from "../src/scale/index.ts";

const buy = (product: string, qty: string) => ({
  product: productId(product),
  qty,
  measured: "after",
  select: { buy: {} },
});

const lib = buildLibrary([
  Bundle.parse({
    format: FORMAT,
    products: [
      { id: productId("crouton"), slug: "crouton", name: "crouton" },
      { id: productId("olive-oil"), slug: "olive-oil", name: "olive oil" },
      { id: productId("sesame-oil"), slug: "sesame-oil", name: "sesame oil" },
      { id: productId("stock"), slug: "stock", name: "stock" },
      { id: productId("soup"), slug: "soup", name: "soup" },
    ],
    implementations: [
      {
        id: "soup",
        produces: [{ port: "out", product: productId("soup") }],
        params: { volume: { kind: "scale", default: "2 [cup_us]" } },
        nodes: [
          { id: "stock", kind: "use", ...buy("stock", "2 [cup_us]") },
          { id: "croutons", kind: "use", ...buy("crouton", "2 {crouton}") },
          {
            id: "oil",
            kind: "choice",
            default: "sesame",
            options: { sesame: buy("sesame-oil", "1/2 [tsp_us]"), olive: buy("olive-oil", "1 [tsp_us]") },
          },
          {
            id: "finish",
            kind: "op",
            technique: techniqueId("stir"),
            text: "Stir in {stock}. Top with {croutons} and {oil}.",
            in: [
              { from: "stock", qty: "1/2 [cup_us]", as_needed: true },
              { from: "croutons", as_needed: true },
              { from: "oil", as_needed: true },
            ],
          },
        ],
        outputs: { out: { from: "finish" } },
      },
    ],
  }),
]);

describe("as-needed draws from purchases", () => {
  it.each([
    { volume: "2 [cup_us]", draw: "½ cup", stock: "2 cups", croutons: "2 croutons", oil: "1 tsp" },
    { volume: "4 [cup_us]", draw: "1 cup", stock: "4 cups", croutons: "4 croutons", oil: "2 tsp" },
  ])(
    "limits a purchase and a chosen oil by their scaled amounts at $volume",
    ({ volume, draw, stock, croutons, oil }) => {
      const exp = expand(lib, "soup", { params: { volume }, choose: { oil: "olive" } });
      expect(lib.issues).toEqual([]);
      expect(exp.issues).toEqual([]);
      const text = renderExpansion(exp, lib);
      expect(text).toContain(
        `Stir in up to ${draw} of the stock. Top with up to ${croutons} and up to ${oil} olive oil.`,
      );
      expect(text).toContain(`← stock (${draw}, as needed), up to ${croutons}, up to ${oil} oil`);
      expect(shoppingList(exp, lib).lines).toMatchObject([
        { product: productId("crouton"), totals: [croutons] },
        { product: productId("stock"), totals: [stock] },
        { product: productId("olive-oil"), totals: [oil] },
      ]);
    },
  );
});
