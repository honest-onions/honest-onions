// @vitest-environment jsdom
import { screen, within } from "@testing-library/react";
import { expect, test } from "vitest";
import type { Schemas } from "../src/api/client.ts";
import { json, renderAt } from "./render.tsx";

const nutrient = { nutrientId: 1, unit: "mg", name: "Nutrient A" };
function show(nutrition?: Schemas["RecipeNutrition"]) {
  renderAt("/recipes/sample", {
    "GET /api/v1/recipes/sample/view": () =>
      json({
        ref: "sample",
        target: "sample",
        title: "Sample",
        maturity: "L2",
        params: [],
        choices: [],
        card: "Sample",
        expanded: "Mix.",
        graph: null,
        shopping: [],
        issues: [],
        nutrition,
      }),
  });
}

test("shows partial contributions and their gaps together, rounding only for display", async () => {
  show({
    complete: false,
    totals: [{ ...nutrient, total: "~1-3/2", perServing: "~1/2-3/4" }],
    gaps: [
      { path: "first", product: "a", name: "First", reason: "missing-nutrient", nutrient },
      { path: "second", product: "b", name: "Second", reason: "unknown-portion" },
      { path: "third", product: "c", name: "Third", reason: "ambiguous-conversion" },
      { path: "fourth", product: "d", name: "Fourth", reason: "unmapped-product" },
    ],
  });
  const region = within(await screen.findByRole("region", { name: "Nutrition estimate" }));
  expect(region.getByText("Partial estimate.")).toBeDefined();
  expect(region.getByText(/about 1–1½ mg for the recipe \(about ½–¾ mg per serving\)/)).toBeDefined();
  expect(region.getByText("First — no reliable amount for Nutrient A (mg)")).toBeDefined();
  expect(region.getByText("Second — unknown weight")).toBeDefined();
  expect(region.getByText("Third — conflicting weights")).toBeDefined();
  expect(region.getByText("Fourth — no reviewed food match")).toBeDefined();
  expect(region.getByText(/USDA FoodData Central/)).toBeDefined();
});

test("a reported zero stays visible without an assumed serving size", async () => {
  show({ complete: true, totals: [{ ...nutrient, total: "0" }], gaps: [] });
  expect(await screen.findByText(/0 mg for the recipe/)).toBeDefined();
  expect(screen.queryByText(/partial estimate|per serving/i)).toBeNull();
});

test("no estimate is shown for a household without mappings", async () => {
  show();
  await screen.findByRole("heading", { name: "As written" });
  expect(screen.queryByText("Nutrition estimate")).toBeNull();
});

test.each([
  ["1/1000", "less than ⅛ mg"],
  ["~1/1000-1/100", "less than ⅛ mg"],
  ["0-1/1000", "0 to less than ⅛ mg"],
  ["1/1000-1/2", "less than ⅛ mg to ½ mg"],
  ["1/8", "⅛ mg"],
])("small nutrient amounts respect the kitchen fraction limit for %s", async (total, display) => {
  show({ complete: true, totals: [{ ...nutrient, total }], gaps: [] });
  const region = await screen.findByRole("region", { name: "Nutrition estimate" });
  expect(region.textContent).toContain(`Nutrient A ${display} for the recipe`);
});

test("labels prepared totals that include a sub-recipe's surplus", async () => {
  show({ complete: true, prepared: "surplus", totals: [{ ...nutrient, total: "5" }], gaps: [] });
  expect(await screen.findByText(/5 mg prepared, including surplus/)).toBeDefined();
  expect(screen.queryByText(/per serving/)).toBeNull();
});
