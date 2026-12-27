import { rat } from "@honestonions/recipe-schema";
import { describe, expect, test } from "vitest";
import { fdcPropose, readSrLegacy, readSrLegacyNutrients } from "../src/index.ts";

const food = { dataType: "SR Legacy", fdcId: 17, description: "Sample onion" };
const nutrient = { id: 23, unitName: "mg" };
const read = (...foodNutrients: unknown[]) => readSrLegacyNutrients({ ...food, foodNutrients });

describe("readSrLegacyNutrients", () => {
  test("keeps the nutrient id distinct from the row id and cites the food without mapping a Product", () => {
    expect(read({ id: 42, nutrient, amount: 0.13 })).toEqual({
      facts: [
        {
          fdcId: 17,
          nutrientId: 23,
          amount: rat(13, 100),
          unit: "mg",
          basis: "100 g",
          provenance: {
            spans: ["fdc 17 nutrient 23 row 42"],
            note: "USDA FDC 17 (SR Legacy), Sample onion",
          },
        },
      ],
      skipped: [],
    });
  });

  test("distinguishes measured zero from missing amounts and absent nutrient data", () => {
    expect(readSrLegacyNutrients(food)).toEqual({ facts: [], skipped: [] });
    const { facts, skipped } = read({ nutrient }, { nutrient, amount: 0 }, { nutrient, amount: null });
    expect(facts).toMatchObject([{ amount: rat(0), provenance: { spans: ["fdc 17 nutrient 23 foodNutrients[1]"] } }]);
    expect(skipped).toEqual(["foodNutrients[0]: missing amount", "foodNutrients[2]: missing amount"]);
  });

  test("withholds both sides of a unit conflict and keeps unrelated nutrients in source order", () => {
    const { facts, skipped } = read(
      { nutrient, amount: 1 },
      { nutrient: { id: 30, unitName: "kcal" }, amount: 7 },
      { nutrient: { ...nutrient, unitName: "g" }, amount: 1 },
      { nutrient: { id: 10, unitName: "g" }, amount: 2 },
    );
    expect(facts.map((f) => [f.nutrientId, f.unit])).toEqual([
      [30, "kcal"],
      [10, "g"],
    ]);
    expect(skipped).toEqual([
      "foodNutrients[0]: inconsistent units for nutrient 23",
      "foodNutrients[2]: inconsistent units for nutrient 23",
    ]);
  });

  test("isolates malformed rows without coercing their amounts or losing a later measurement", () => {
    const invalid = [
      null,
      { nutrient: [], amount: 1 },
      { nutrient: { id: 1.5, unitName: "g" }, amount: 1 },
      { nutrient: { id: 5, unitName: "  " }, amount: 1 },
      { id: -1, nutrient, amount: 1 },
      ...["0", -1, NaN, Infinity, 1e-8, Number.MAX_SAFE_INTEGER + 1].map((amount) => ({ nutrient, amount })),
    ];
    const { facts, skipped } = read(...invalid, { nutrient, amount: 1.5 });
    expect(facts).toMatchObject([{ amount: rat(3, 2) }]);
    expect(skipped).toHaveLength(invalid.length);
  });

  test("requires the food identity and record type before assigning a 100 g basis", () => {
    expect(() => readSrLegacyNutrients({ ...food, dataType: "Branded" })).toThrow(TypeError);
    expect(() => readSrLegacyNutrients({ ...food, fdcId: 0 })).toThrow(TypeError);
    expect(() => readSrLegacyNutrients({ ...food, foodNutrients: {} })).toThrow(TypeError);
  });

  test("leaves portion proposals unchanged and never derives a counted unit from the description", () => {
    const plain = {
      ...food,
      foodPortions: [
        { id: 1, amount: 1, modifier: "cup", gramWeight: 120 },
        { id: 2, amount: 1, modifier: "medium", gramWeight: 80 },
      ],
    };
    const combined = { ...plain, foodNutrients: [{ nutrient, amount: 2 }] };
    const proposals = (record: unknown) => readSrLegacy({ SRLegacyFoods: [record] }).map((f) => fdcPropose(f));
    expect(readSrLegacyNutrients(combined).facts).toHaveLength(1);
    expect(proposals(combined)).toEqual(proposals(plain));
    expect(proposals(combined)).toMatchObject([
      { facts: [{ qty: "1 [cup_us]", equals: "120 g" }], skipped: ["1 medium = 80 g"] },
    ]);
  });
});
