import { z } from "@hono/zod-openapi";
import { type FdcNutrientFact, readSrLegacyNutrients } from "@honestonions/converters";
import { compareCodeUnits, type Expansion, type Library, productName } from "@honestonions/engines/core";
import { nutrition, type NutrientAmount } from "@honestonions/engines/scale";
import { eq, formatQuantity, formatRational, ProductId, type Rational } from "@honestonions/recipe-schema";

export const Nutrient = z.object({
  nutrientId: z.number().int().positive(),
  unit: z.string().trim().min(1),
  name: z.string().trim().min(1),
});
const Amount = z.string().openapi({
  description: "Exact quantity without the source unit, including any approximation or range, e.g. ~1/2-3/4.",
});

export const RecipeNutrition = z
  .object({
    complete: z.boolean(),
    servings: z.string().optional(),
    prepared: z.enum(["surplus", "discard", "multiple-outputs"]).optional().openapi({
      description: "When present, totals cover all ingredients prepared and cannot be divided among servings.",
    }),
    totals: z.array(Nutrient.extend({ total: Amount, perServing: Amount.optional() })),
    gaps: z.array(
      z.object({
        product: ProductId,
        name: z.string(),
        path: z.string(),
        reason: z.enum(["unmapped-product", "unknown-portion", "ambiguous-conversion", "missing-nutrient"]),
        nutrient: Nutrient.optional(),
      }),
    ),
  })
  .openapi("RecipeNutrition", {
    description: "Known contributions from the selected ingredients, using reviewed USDA FoodData Central links.",
  });

/** A household's reviewed nutritionKey → FDC id links, SR Legacy records by id and requested nutrients. */
export interface ReviewedNutrition {
  readonly products: ReadonlyMap<string, number>;
  readonly foods: ReadonlyMap<number, unknown>;
  readonly nutrients: readonly z.infer<typeof Nutrient>[];
}

const keyOf = ({ nutrientId, unit }: { nutrientId: number; unit: string }) => `${nutrientId}:${unit}`;

/** Keep only unambiguous amounts in the requested source units. Missing or invalid records yield gaps. */
function readFood(fdcId: number, food: unknown, requested: ReadonlyMap<string, unknown>) {
  const amounts = new Map<string, Rational>();
  let facts: FdcNutrientFact[];
  try {
    facts = readSrLegacyNutrients(food).facts;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return amounts;
  }
  const conflicting = new Set<string>();
  for (const fact of facts) {
    const key = keyOf(fact);
    if (fact.fdcId !== fdcId || !requested.has(key)) continue;
    const previous = amounts.get(key);
    if (previous && !eq(previous, fact.amount)) conflicting.add(key);
    amounts.set(key, fact.amount);
  }
  for (const key of conflicting) amounts.delete(key);
  return amounts;
}

function amountOf({ lo, hi, approx }: NutrientAmount) {
  return formatQuantity({ terms: [{ lo, approx, ...(eq(lo, hi) ? {} : { hi }) }] });
}

function ingredientName(library: Library, product: string, state?: Readonly<Record<string, string>>) {
  const name = productName(library, product);
  if (!state) return name;
  const values = Object.keys(state)
    .sort(compareCodeUnits)
    .map((key) => state[key]);
  return `${name} [${values.join(", ")}]`;
}

/** Prepare the household's lookup once when building the API. Only the expansion selects ingredients. */
export function prepareNutrition({ products, foods, nutrients }: ReviewedNutrition) {
  const labels = new Map(nutrients.map((n) => Nutrient.parse(n)).map((n) => [keyOf(n), n]));
  const requested = [...labels.keys()];
  const facts = new Map<string, ReadonlyMap<string, Rational>>();
  for (const [key, id] of products) facts.set(key, readFood(id, foods.get(id), labels));

  return (expansion: Expansion, library: Library, issues: readonly string[]): z.infer<typeof RecipeNutrition> => {
    const estimate = nutrition(expansion, library, facts, requested);
    return {
      complete: estimate.complete && issues.length === 0,
      ...(estimate.prepared && { prepared: estimate.prepared }),
      ...(estimate.servings && { servings: formatRational(estimate.servings) }),
      totals: [...labels].flatMap(([key, label]) => {
        const total = estimate.totals.get(key);
        if (!total) return [];
        const serving = estimate.perServing?.get(key);
        return [{ ...label, total: amountOf(total), ...(serving && { perServing: amountOf(serving) }) }];
      }),
      gaps: estimate.gaps.map(({ path, product, state, reason, nutrient }) => ({
        path,
        product,
        name: ingredientName(library, product, state),
        reason,
        ...(nutrient && { nutrient: labels.get(nutrient) }),
      })),
    };
  };
}
