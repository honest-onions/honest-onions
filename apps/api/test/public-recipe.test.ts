import { describe, expect, it } from "vitest";
import { renderPublicRecipe, type PublicComponent, type PublicRecipe } from "../src/public-recipe.ts";

const recipe: PublicRecipe = {
  title: "Cloud pudding",
  canonicalUrl: "https://example.org/recipes/cloud",
  attribution: { name: "Ada Cook" },
  componentIds: ["base", "finish"],
};

const base: PublicComponent = {
  ingredients: [
    { quantity: "1/2 [cup_us]", name: "milk" },
    { quantity: "20 g", name: "sugar" },
  ],
  steps: ["Warm the milk.", "Stir in the sugar."],
};

const finish: PublicComponent = {
  ingredients: [{ quantity: "1/4 [cup_us]", name: "cream" }],
  steps: ["Fold in the cream."],
};

// Intentionally different from the presentation order.
const components = new Map<string, PublicComponent>([
  ["finish", finish],
  ["base", base],
]);

function structuredData(html: string): unknown {
  const scripts = Array.from(html.matchAll(/<script type="application\/ld\+json">([^<]*)<\/script>/g));
  expect(scripts).toHaveLength(1);
  const json = scripts[0]?.[1];
  if (json === undefined) throw new Error("Missing Recipe JSON-LD");
  return JSON.parse(json);
}

function visibleList(html: string, tag: "ul" | "ol"): string[] {
  const body = html.split(`<${tag}>`)[1]?.split(`</${tag}>`)[0];
  if (body === undefined) throw new Error(`Missing ${tag}`);
  return Array.from(body.matchAll(/<li>([^<]*)<\/li>/g), (match) => {
    const value = match[1];
    if (value === undefined) throw new Error("Missing list item");
    return value;
  });
}

describe("renderPublicRecipe", () => {
  it("publishes the same quantities and ordered instructions in HTML and JSON-LD", async () => {
    const response = renderPublicRecipe(recipe, components);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");

    const html = await response.text();
    expect(html).toContain("<title>Cloud pudding</title>");
    expect(html).toContain("<h1>Cloud pudding</h1>");
    expect(html).toContain("<p>By Ada Cook</p>");
    expect(html).toContain('<link rel="canonical" href="https://example.org/recipes/cloud">');
    expect(html.match(/<script\b/g)).toHaveLength(1);
    expect(html).not.toContain(" src=");

    const ingredients = visibleList(html, "ul");
    const steps = visibleList(html, "ol");
    expect(ingredients).toEqual(["½ cup milk", "20 g sugar", "¼ cup cream"]);
    expect(steps).toEqual(["Warm the milk.", "Stir in the sugar.", "Fold in the cream."]);

    expect(structuredData(html)).toEqual({
      "@context": "https://schema.org",
      "@type": "Recipe",
      name: recipe.title,
      url: recipe.canonicalUrl,
      author: { "@type": "Person", name: "Ada Cook" },
      recipeIngredient: ingredients,
      recipeInstructions: steps.map((text, index) => ({
        "@type": "HowToStep",
        position: index + 1,
        text,
      })),
    });
  });

  it("omits absent optional fields without inventing values", async () => {
    const html = await renderPublicRecipe(recipe, components).text();
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("undefined");
    expect(structuredData(html)).not.toHaveProperty("description");
    expect(structuredData(html)).not.toHaveProperty("author.url");
  });

  it("escapes hostile content in HTML while preserving JSON-LD text", async () => {
    const hostile = `</script><img src=x onerror="alert(1)"> & '`;
    const url = "https://example.org/author?a=1&b=2";
    const input = {
      ...recipe,
      title: hostile,
      description: hostile,
      attribution: { name: hostile, url },
      componentIds: ["base"],
    };
    const parts = new Map([["base", { ingredients: [{ quantity: "20 g", name: hostile }], steps: [hostile] }]]);

    const html = await renderPublicRecipe(input, parts).text();
    const escaped = "&lt;/script&gt;&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &#39;";
    expect(html).toContain(`<h1>${escaped}</h1>`);
    expect(html).toContain(`<p>${escaped}</p>`);
    expect(html).toContain(`<li>20 g ${escaped}</li>`);
    expect(html).toContain(`<li>${escaped}</li>`);
    expect(html).toContain(`<a href="https://example.org/author?a=1&amp;b=2">${escaped}</a>`);
    expect(html).not.toContain("<img");
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    expect(structuredData(html)).toMatchObject({
      name: hostile,
      description: hostile,
      author: { name: hostile, url },
      recipeIngredient: [`20 g ${hostile}`],
      recipeInstructions: [{ text: hostile }],
    });
  });

  it("excludes private fields at every level and unreferenced components", async () => {
    const secret = "HOUSEHOLD-ONLY-917";
    const input = {
      ...recipe,
      privateNotes: secret,
      attribution: { name: "Ada Cook", email: secret },
    };
    const privateBase = {
      ...base,
      householdId: secret,
      ingredients: base.ingredients.map((item) => ({ ...item, supplier: secret })),
    };
    const parts = new Map(components);
    parts.set("base", privateBase);
    parts.set("unused", { ...finish, steps: [secret] });

    const response = renderPublicRecipe(input, parts);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain(secret);
  });

  it("fails closed when a public component is missing despite private fallback data", async () => {
    const input = {
      ...recipe,
      componentIds: ["base", "private-id"],
      privateComponents: { "private-id": finish },
    };
    const response = renderPublicRecipe(input, components);
    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).toBe("Recipe unavailable.");
  });

  it.each([
    "http://example.org",
    "javascript:alert(1)",
    "//example.org",
    "https://user:password@example.org",
    "https://user@example.org",
    "https://@example.org",
  ])("rejects unsafe canonical and attribution URLs %s", (url) => {
    expect(renderPublicRecipe({ ...recipe, canonicalUrl: url }, components).status).toBe(404);
    const input = { ...recipe, attribution: { name: "Ada Cook", url } };
    expect(renderPublicRecipe(input, components).status).toBe(404);
  });

  it("refuses a malformed quantity without publishing a partial recipe", async () => {
    const parts = new Map(components);
    parts.set("finish", {
      ...finish,
      ingredients: [{ quantity: "bad quantity", name: "cream" }],
    });
    const response = renderPublicRecipe(recipe, parts);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Recipe unavailable.");
  });
});

it("refuses a missing key even when trimming would locate another component", async () => {
  const response = renderPublicRecipe({ ...recipe, componentIds: ["base "] }, components);
  expect(response.status).toBe(404);
  expect(await response.text()).toBe("Recipe unavailable.");
});
it("refuses empty public fields and noncanonical quantities", () => {
  for (const item of [
    { ...recipe, title: " " },
    { ...recipe, attribution: { name: "" } },
    { ...recipe, componentIds: [] },
  ]) {
    expect(renderPublicRecipe(item, components).status).toBe(404);
  }
  for (const entry of [
    { ...base, ingredients: [] },
    { ...base, steps: [] },
    { ...base, ingredients: [{ quantity: " 20 g ", name: "sugar" }] },
  ]) {
    expect(renderPublicRecipe(recipe, new Map(components).set("base", entry)).status).toBe(404);
  }
});
