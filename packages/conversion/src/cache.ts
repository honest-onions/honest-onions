import { createHash } from "node:crypto";
import * as z from "zod";
import { slug, type ConversionSource } from "./source.ts";

/** Fields of a normalized corpus recipe used for conversion. */
export const corpusSource = z.object({
  corpus: z.string(),
  id: z.string(),
  title: z.string(),
  url: z.string().optional(),
  ingredients: z.array(z.string()),
  steps: z.array(z.object({ text: z.string() })),
});

/** Both start and eval use the same source and filename. Field order is part of the existing cache key. */
export function conversionEntry(recipe: z.infer<typeof corpusSource>): { source: ConversionSource; file: string } {
  return sourceEntry(recipe.corpus, recipe.id, {
    id: slug(recipe.title),
    title: recipe.title,
    url: recipe.url,
    ingredients: recipe.ingredients,
    steps: recipe.steps.map((step) => step.text),
  });
}

/** Saved gold sources already have the id the graph and citations use. Never derive it again from the title. */
export function sourceEntry(corpus: string, recipeId: string, source: ConversionSource) {
  const hash = createHash("sha256").update(JSON.stringify(source)).digest("hex").slice(0, 12);
  return { source, file: `${slug(`${corpus}-${recipeId}`)}-${hash}.json` };
}
