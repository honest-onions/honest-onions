import { productId, techniqueId } from "./references.ts";
import { Implementation } from "@honestonions/recipe-schema";
import { expect, it } from "vitest";
import { graphIssues, unusableRecipe } from "../src/core/index.ts";

it("reports unusable quantity references once in node order, independently of other recipe graph issues", () => {
  const impl = Implementation.parse({
    id: "stock",
    params: { texture: { kind: "state", default: "smooth" } },
    produces: [{ port: "out", product: productId("stock") }],
    nodes: [
      { id: "water", kind: "input", product: productId("water"), qty: "$texture" },
      { id: "mix", kind: "op", technique: techniqueId("mix"), text: "Mix.", in: ["water", "peas"] },
      {
        id: "salt",
        kind: "use",
        product: productId("salt"),
        qty: "$constructor",
        measured: "after",
        select: { buy: {} },
      },
    ],
    outputs: { out: { from: "mix" } },
  });
  const state = "stock/water: state param $texture is not a quantity";
  const missing = "stock/salt: unknown param $constructor";
  expect(graphIssues(impl)).toEqual([state, 'stock/mix: unknown dependency "peas"', missing]);
  expect(unusableRecipe(impl).issues).toEqual([state, missing]);
});
