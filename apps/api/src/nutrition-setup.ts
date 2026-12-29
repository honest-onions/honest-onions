import { nutritionKey } from "@honestonions/engines/scale";
import { canonicalProblems, ProductId } from "@honestonions/recipe-schema";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { Nutrient, type ReviewedNutrition } from "./nutrition.ts";

const fdcId = z.int().positive();
const label = z
  .string()
  .min(1)
  .refine((text) => text === text.trim());
const state = z
  .record(label, label)
  .refine((value) => Object.keys(value).length > 0 && !canonicalProblems(value).length);
const config = z
  .array(
    z.strictObject({
      householdId: z.uuid().toLowerCase(),
      products: z.array(z.strictObject({ product: ProductId, fdcId, state: state.optional() })).min(1),
      nutrients: z.array(Nutrient.strict()).min(1),
      // Preserve the full records for readSrLegacyNutrients, which validates the individual amounts.
      foods: z
        .array(
          z.looseObject({
            dataType: z.literal("SR Legacy"),
            fdcId,
            foodNutrients: z.array(z.unknown()).optional(),
          }),
        )
        .min(1),
    }),
  )
  .min(1);

/** Load the operator's private, reviewed mappings at startup. Never log the path or any household data. */
export async function nutritionFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): Promise<ReadonlyMap<string, ReviewedNutrition> | undefined> {
  const path = env["FDC_NUTRITION_FILE"]?.trim();
  if (!path) return undefined;
  let data: unknown;
  try {
    // SR Legacy records contain JSON decimals. Only the converter interprets their amounts.
    data = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new Error("FDC_NUTRITION_FILE must point to a readable local JSON file");
  }
  const parsed = config.safeParse(data);
  if (!parsed.success) throw new Error("FDC_NUTRITION_FILE contains invalid household nutrition data");
  const households = new Map<string, ReviewedNutrition>();
  for (const entry of parsed.data) {
    const { householdId, nutrients } = entry;
    const products = new Map(entry.products.map(({ product, state, fdcId }) => [nutritionKey(product, state), fdcId]));
    const foods = new Map(entry.foods.map((food) => [food.fdcId, food]));
    if (
      households.has(householdId) ||
      products.size !== entry.products.length ||
      foods.size !== entry.foods.length ||
      new Set(nutrients.map((n) => n.nutrientId)).size !== nutrients.length
    )
      throw new Error("FDC_NUTRITION_FILE contains duplicate IDs");
    if (entry.products.some((link) => !foods.has(link.fdcId))) {
      throw new Error("FDC_NUTRITION_FILE contains a link to a missing food");
    }
    households.set(householdId, { products, foods, nutrients });
  }
  return households;
}
