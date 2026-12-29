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
