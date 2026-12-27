// USDA FoodData Central, SR Legacy (ADR-011). A food description is evidence only.
// Input is one SRLegacyFoods entry with dataType "SR Legacy", fdcId and optional description.
// Each foodNutrients row supplies nutrient.{id, unitName}, amount per 100 g and an optional row id.
// Unit names are source labels, compared after trimming. An absent list means no reported amounts.
import { parseLooseNumber, type Rational } from "@honestonions/recipe-schema";
import { isRecord } from "./record.ts";

/** One reported nutrient amount per 100 g of the food, in the source unit. */
export interface FdcNutrientFact {
  readonly fdcId: number;
  readonly nutrientId: number;
  readonly amount: Rational;
  readonly unit: string;
  readonly basis: "100 g";
  readonly provenance: { readonly spans: string[]; readonly note: string };
}

const validId = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0;

function readNutrient(row: unknown) {
  if (!isRecord(row) || !isRecord(row.nutrient)) return "malformed nutrient";
  const { id, nutrient, amount } = row;
  if (id !== undefined && !validId(id)) return "invalid row id";
  if (!validId(nutrient.id)) return "invalid nutrient id";
  const unit = typeof nutrient.unitName === "string" ? nutrient.unitName.trim() : "";
  if (!unit) return "missing unit";
  if (amount === undefined || amount === null) return "missing amount";
  // Like portions, SR Legacy amounts are short JSON decimals. Exponents are outside parseLooseNumber's grammar.
  if (
    typeof amount !== "number" ||
    !Number.isFinite(amount) ||
    amount < 0 ||
    amount > Number.MAX_SAFE_INTEGER ||
    String(amount).includes("e")
  ) {
    return "invalid amount";
  }
  return { id, nutrientId: nutrient.id, unit, amount: parseLooseNumber(String(amount)) };
}

/** Read one SR Legacy food's foodNutrients in source order, reporting unusable rows by zero-based index. */
export function readSrLegacyNutrients(food: unknown): { facts: FdcNutrientFact[]; skipped: string[] } {
  if (!isRecord(food) || food.dataType !== "SR Legacy" || !validId(food.fdcId)) {
    throw new TypeError("expected an SR Legacy food with an fdcId");
  }
  const { fdcId, description, foodNutrients } = food;
  const rows = foodNutrients ?? [];
  if (!Array.isArray(rows)) throw new TypeError("expected a foodNutrients array");
  const nutrients = Array.from(rows, readNutrient);

  // A later disagreement invalidates the first row too. Never guess a unit or convert between them.
  const units = new Map<number, string | null>();
  for (const row of nutrients) {
    if (typeof row === "string") continue;
    const previous = units.get(row.nutrientId);
    if (previous === undefined) units.set(row.nutrientId, row.unit);
    else if (previous !== row.unit) units.set(row.nutrientId, null);
  }

  const facts: FdcNutrientFact[] = [];
  const skipped: string[] = [];
  const label = typeof description === "string" ? `, ${description}` : "";
  for (const [index, row] of nutrients.entries()) {
    const path = `foodNutrients[${index}]`;
    if (typeof row === "string") {
      skipped.push(`${path}: ${row}`);
      continue;
    }
    const { id, nutrientId, unit, amount } = row;
    if (units.get(nutrientId) === null) {
      skipped.push(`${path}: inconsistent units for nutrient ${nutrientId}`);
      continue;
    }
    const source = id === undefined ? path : `row ${id}`;
    facts.push({
      fdcId,
      nutrientId,
      amount,
      unit,
      basis: "100 g",
      provenance: {
        spans: [`fdc ${fdcId} nutrient ${nutrientId} ${source}`],
        note: `USDA FDC ${fdcId} (SR Legacy)${label}`,
      },
    });
  }
  return { facts, skipped };
}
