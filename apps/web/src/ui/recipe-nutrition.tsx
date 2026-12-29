import { cmp, displayQuantity, parseQuantity, rat, ZERO } from "@honestonions/recipe-schema";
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

const eighth = rat(1, 8);

// Keep FDC units verbatim. The kitchen display rounds even trace amounts up to an eighth.
function amount(value: string, unit: string) {
  const quantity = parseQuantity(value);
  const term = quantity.terms[0];
  if (term && cmp(term.lo, eighth) < 0) {
    const { lo, hi, approx } = term;
    const small = `less than ⅛ ${unit}`;
    if (hi && cmp(hi, eighth) < 0) return cmp(lo, ZERO) === 0 ? `0 to ${small}` : small;
    if (cmp(lo, ZERO) > 0) {
      return hi ? `${small} to ${displayQuantity({ terms: [{ lo: hi, approx }] })} ${unit}` : small;
    }
  }
  return `${displayQuantity(quantity)} ${unit}`;
}

const preparedLabels = {
  surplus: "prepared, including surplus",
  discard: "prepared, including discarded portions",
  "multiple-outputs": "prepared across all outputs",
};

/** Show coverage beside known totals. A missing contribution never appears as zero. */
export function RecipeNutrition({ estimate, hasIssues }: { estimate: Estimate; hasIssues: boolean }) {
  const { complete, totals, gaps, prepared } = estimate;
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
                <strong>{name}</strong> {amount(total, unit)} {prepared ? preparedLabels[prepared] : "for the recipe"}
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
