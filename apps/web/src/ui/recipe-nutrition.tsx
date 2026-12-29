import { displayQuantity, parseQuantity } from "@honestonions/recipe-schema";
import type { Schemas } from "../api/client.ts";

type Estimate = Schemas["RecipeNutrition"];

function missing({ reason, nutrient }: Estimate["gaps"][number]) {
  switch (reason) {
    case "unmapped-product":
      return "no reviewed food match";
    case "unknown-portion":
      return "unknown weight";
    case "ambiguous-conversion":
      return "conflicting weights";
    case "missing-nutrient":
      return nutrient ? `no reliable amount for ${nutrient.name} (${nutrient.unit})` : "missing nutrient data";
  }
}

// FDC unit labels are separate from the recipe's quantity grammar.
const amount = (value: string, unit: string) => `${displayQuantity(parseQuantity(value))} ${unit}`;

/** Show coverage beside known totals. A missing contribution never appears as zero. */
export function RecipeNutrition({ estimate, hasIssues }: { estimate: Estimate; hasIssues: boolean }) {
  const { complete, totals, gaps } = estimate;
  return (
    <section aria-labelledby="nutrition-heading">
      <h2 id="nutrition-heading">Nutrition estimate</h2>
      {totals.length === 0 ? (
        <p>No nutrient amounts available.</p>
      ) : (
        <>
          {!complete && (
            <p>
              <strong>Partial estimate.</strong> Totals include only known amounts.
            </p>
          )}
          <ul>
            {totals.map(({ nutrientId, unit, name, total, perServing }) => (
              <li key={`${nutrientId}:${unit}`}>
                <strong>{name}</strong> {amount(total, unit)} for the recipe
                {perServing === undefined ? null : ` (${amount(perServing, unit)} per serving)`}
              </li>
            ))}
          </ul>
        </>
      )}
      {gaps.length > 0 && (
        <>
          <h3>Missing from the estimate</h3>
          <ul>
            {gaps.map((gap, index) => (
              <li key={index}>
                {gap.name} — {missing(gap)}
              </li>
            ))}
          </ul>
        </>
      )}
      {hasIssues && <p>Recipe problems may affect this estimate. See Problems below.</p>}
      <p>Based on USDA FoodData Central (SR Legacy).</p>
    </section>
  );
}
