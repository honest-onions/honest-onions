import { displayQuantity, isCanonicalQuantity, parseQuantity } from "@honestonions/recipe-schema";
import { z } from "zod";

const text = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !value.includes("\0"));

const publicUrl = text.refine((value) => {
  if (!/^https:\/\/[^/?#@\\\s]+(?:[/?#]|$)/i.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
});

const ingredient = z.object({
  name: text,
  quantity: z.string().refine(isCanonicalQuantity),
});

const component = z.object({
  ingredients: z.array(ingredient).min(1),
  steps: z.array(text).min(1),
});

const recipe = z.object({
  title: text,
  canonicalUrl: publicUrl,
  description: text.optional(),
  attribution: z.object({
    name: text,
    url: publicUrl.optional(),
  }),
  componentIds: z
    .array(
      z
        .string()
        .min(1)
        .refine((id) => id.trim() === id && !id.includes("\0")),
    )
    .min(1),
});

/** Synthetic publication input, with component references in presentation order. */
export type PublicRecipe = z.input<typeof recipe>;

/** An explicitly published component with canonical ingredient quantities. */
export type PublicComponent = z.input<typeof component>;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function unavailable(): Response {
  return new Response("Recipe unavailable.", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/** Render a static public recipe using only the supplied publication data. */
export function renderPublicRecipe(
  input: PublicRecipe,
  publicComponents: ReadonlyMap<string, PublicComponent>,
): Response {
  const result = recipe.safeParse(input);
  if (!result.success) return unavailable();

  const { title, canonicalUrl, description, attribution, componentIds } = result.data;
  const ingredients: string[] = [];
  const steps: string[] = [];

  for (const id of componentIds) {
    const part = component.safeParse(publicComponents.get(id));
    if (!part.success) return unavailable();

    for (const item of part.data.ingredients) {
      const quantity = parseQuantity(item.quantity);
      ingredients.push(`${displayQuantity(quantity)} ${item.name}`);
    }
    steps.push(...part.data.steps);
  }

  const structured = {
    "@context": "https://schema.org",
    "@type": "Recipe",
    name: title,
    url: canonicalUrl,
    ...(description === undefined ? {} : { description }),
    author: {
      "@type": "Person",
      name: attribution.name,
      ...(attribution.url === undefined ? {} : { url: attribution.url }),
    },
    recipeIngredient: ingredients,
    recipeInstructions: steps.map((step, index) => ({
      "@type": "HowToStep",
      position: index + 1,
      text: step,
    })),
  };

  const json = JSON.stringify(structured)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");

  const author = escapeHtml(attribution.name);
  const credit = attribution.url === undefined ? author : `<a href="${escapeHtml(attribution.url)}">${author}</a>`;
  const summary = description === undefined ? "" : `<p>${escapeHtml(description)}</p>`;
  const list = (items: readonly string[]) => items.map((item) => `<li>${escapeHtml(item)}</li>`).join("");

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<link rel="canonical" href="${escapeHtml(canonicalUrl)}">
<script type="application/ld+json">${json}</script>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
<p>By ${credit}</p>
${summary}
<h2>Ingredients</h2>
<ul>${list(ingredients)}</ul>
<h2>Instructions</h2>
<ol>${list(steps)}</ol>
</main>
</body>
</html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
