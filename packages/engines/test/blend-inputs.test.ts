import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Bundle, parseQuantity, parseStrictJson } from "@honestonions/recipe-schema";
import { buildLibrary, expand } from "../src/core/index.ts";
import { blendInputs, shoppingList } from "../src/scale/index.ts";

const dir = join(import.meta.dirname, "../../../fixtures/recipes");
const lib = buildLibrary(
  readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => Bundle.parse(parseStrictJson(readFileSync(join(dir, f), "utf8")))),
);

it("scales the selected crust blend for two pies before rounding purchases", () => {
  const exp = expand(lib, "peanut-butter-pie", { params: { pies: "2 {pie}" }, choose: { "shell/flour": "gf-blend" } });
  expect(exp.issues).toEqual([]);
  const flour = exp.nodes.find((n) => n.path === "shell/flour")!;
  expect(blendInputs(flour)).toEqual([
    { product: "flour-gluten-free", qty: parseQuantity("1 [cup_us]") },
    { product: "xanthan-gum", qty: parseQuantity("1/4 [tsp_us]") },
  ]);
  expect(shoppingList(exp, lib).lines.find((line) => line.product === "xanthan-gum")).toMatchObject({
    parts: [{ path: "shell/flour:gf-blend", qty: "¼ tsp" }],
    totals: ["1 tsp (need ¼)"],
  });
});

it("keeps the default single flour separate from blend inputs", () => {
  const exp = expand(lib, "peanut-butter-pie");
  const flour = exp.nodes.find((n) => n.path === "shell/flour")!;
  expect(blendInputs(flour)).toBeUndefined();
});
