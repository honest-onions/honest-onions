// A RecipeSage JSON-LD export to L0: one bundle per Recipe it holds, built on the schema.org converter
// (ADR-014: interoperate through data only; never copy their code). The export is read for its recipes.
import type { Bundle } from "@honestonions/recipe-schema";
import { isRecord, skippedRecipe, textField, type SkippedRecipe } from "./record.ts";
import { findRecipes, fromSchemaOrg, nameOf, withNotes, type SchemaOrgSource } from "./schema-org.ts";
import { textPieces } from "./text.ts";

/** Every comment's text (a string, or an object's `text`), split and cleaned, in order. */
function commentNotes(value: unknown): string[] {
  const items = Array.isArray(value) ? value : [value];
  return items.flatMap((item) => {
    if (typeof item === "string") return textPieces(item);
    return isRecord(item) && typeof item.text === "string" ? textPieces(item.text) : [];
  });
}

/** The recipe as the schema.org converter should see it: `creditText` stands in for a missing publisher. */
function forConversion(recipe: Record<string, unknown>, credit: string): Record<string, unknown> {
  if (credit === "" || nameOf(recipe.publisher) !== undefined || nameOf(recipe.author) !== undefined) return recipe;
  return { ...recipe, publisher: credit };
}

/** One L0 bundle per Recipe in a RecipeSage JSON-LD export, plus the recipes it couldn't convert. */
export function fromRecipeSage(
  exported: unknown,
  source: { readonly retrieved: string },
): { bundles: Bundle[]; skipped: SkippedRecipe[] } {
  const recipes = findRecipes(exported);
  if (recipes.length === 0) throw new Error("no schema.org Recipe found");
  const bundles: Bundle[] = [];
  const skipped: SkippedRecipe[] = [];
  for (const [index, recipe] of recipes.entries()) {
    const name = nameOf(recipe.name);
    const basedOn = textField(recipe.isBasedOn);
    const convertedSource: SchemaOrgSource = basedOn === "" ? source : { ...source, url: basedOn };
    try {
      const bundle = fromSchemaOrg(forConversion(recipe, textField(recipe.creditText)), convertedSource);
      bundles.push(withNotes(bundle, commentNotes(recipe.comment)));
    } catch (error) {
      skipped.push(skippedRecipe(index, name, error));
    }
  }
  return { bundles, skipped };
}
