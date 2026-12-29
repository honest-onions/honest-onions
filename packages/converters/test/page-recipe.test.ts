import { Bundle } from "@honestonions/recipe-schema";
import { describe, expect, test } from "vitest";
import { fromSchemaOrg, pageRecipe } from "../src/index.ts";

const article = (contents: string) => `<article itemscope itemtype="https://schema.org/Recipe">${contents}</article>`;
const simple = article(`
  <h1 itemprop=name>Rice</h1>
  <span itemprop=recipeIngredient>rice</span>
  <p itemprop=recipeInstructions>Steam.</p>`);

function convert(html: string) {
  const found = pageRecipe(html);
  if (!found) throw new Error("missing recipe");
  return Bundle.parse(fromSchemaOrg(found.recipe, { retrieved: "2026-12-12", ...found.source }));
}

describe("pageRecipe", () => {
  test("imports inline microdata in order through the private L0 converter", () => {
    const html = `<main ITEMSCOPE="" ITEMTYPE='http://schema.org/Article http://schema.org/Recipe'>
      <meta itemprop="headline name" content="Lime &amp; ice">
      <div itemprop=author itemscope itemtype=https://schema.org/Person><b itemprop=name>Lee</b></div>
      <time itemprop=prepTime datetime=PT5M>5 minutes</time>
      <data itemprop=recipeYield value=2>two bowls</data>
      <ul>
        <li itemprop=recipeIngredient>1&nbsp;<b itemprop=name>lime</b></li>
        <li itemprop=recipeIngredient>ice</li>
        <li itemprop=recipeIngredient>ice</li>
      </ul>
      <div itemprop=recipeInstructions itemscope itemtype=https://schema.org/HowToSection>
        <span itemprop=name>Prep</span>
        <div itemprop=itemListElement itemscope itemtype=http://schema.org/HowToStep>
          <b itemprop=name>Juice</b>
          <span itemprop=text>Squeeze the <em>lime</em>.</span>
        </div>
      </div>
      <ol itemprop=recipeInstructions><li>Add ice.</li><li>Stir.<br>Serve.</li></ol>
    </main>`;
    const bundle = convert(html);
    expect(bundle.sources).toMatchObject([
      { title: "Lime & ice", via: "schema.org microdata", license_status: "private-source", publisher: "Lee" },
    ]);
    expect(bundle.implementations).toMatchObject([
      {
        maturity: "L0",
        name: "Lime & ice",
        raw_ingredients: ["1 lime", "ice", "ice"],
        nodes: [{ text: "Squeeze the lime." }, { text: "Add ice." }, { text: "Stir." }, { text: "Serve." }],
        notes: ["prepTime: 5 min"],
        produces: [{ qty: "2 {serving}" }],
        provenance: { status: "private-source", note: expect.stringContaining("microdata") },
      },
    ]);
  });

  test.each(["recipeInstructions", "itemListElement"])(
    "preserves text before and after a scoped step inside %s",
    (field) => {
      const directions = `<div itemprop=${field}>Heat.<em><span itemprop=${field} itemscope itemtype="https://schema.org/HowToStep"><span itemprop=text>Serve.</span></span></em>Cool.</div>`;
      const instructions =
        field === "recipeInstructions"
          ? directions
          : `<div itemprop=recipeInstructions itemscope itemtype="https://schema.org/HowToSection">${directions}</div>`;
      const html = article(`<meta itemprop=recipeIngredient content="water">${instructions}`);
      expect(convert(html).implementations[0]?.nodes).toMatchObject([
        { text: "Heat." },
        { text: "Serve." },
        { text: "Cool." },
      ]);
    },
  );

  test("ignores unrelated scopes, examples and later recipes", () => {
    const html = `<!-- ${simple} --><textarea>${simple}</textarea><template>${simple}</template>
      <script>${simple}</script><style>${simple}</style><div title='${simple}'></div>
      <h2 itemprop=name>Outside</h2>
      ${article(`
        <div itemscope itemtype="https://schema.org/Review"><span itemprop=name>Review</span></div>
        ${simple}
        <h2 itemprop=name>Beans</h2>
        <meta itemprop=recipeIngredient content="beans">
        <p itemprop=recipeInstructions>Cook<script>omit</script><svg><text>omit</text></svg><!-- comment -->.</p>
      `)}${simple}`;
    expect(convert(html).implementations).toMatchObject([
      { name: "Beans", raw_ingredients: ["beans"], nodes: [{ text: "Cook." }] },
    ]);
  });

  test("a JSON-LD Recipe wins even if incomplete, but malformed and unrelated blocks allow microdata", () => {
    const other =
      '<script type="application/ld+json">{oops</script><script type="application/ld+json">{"@type":"WebPage"}</script>';
    expect(convert(other + simple).implementations[0]?.name).toBe("Rice");
    const json = '<script type="application/ld+json">{"@type":"Recipe","name":"Other"}</script>';
    expect(() => convert(simple + json)).toThrow("recipe has no ingredients");
  });

  test("bounds the nesting of markup inside a Recipe", () => {
    const nested = (depth: number) => article("<div>".repeat(depth) + "</div>".repeat(depth));
    expect(pageRecipe(nested(127))).toBeDefined();
    expect(pageRecipe(nested(128))).toBeUndefined();
  });

  test.each([
    '<div itemtype="https://schema.org/Recipe"></div>',
    '<div itemscope itemtype="https://example.org/Recipe"></div>',
    '<div itemscope itemtype="https://schema.org/RecipeBook"></div>',
    '<div data-itemscope itemtype="https://schema.org/Recipe"></div>',
    '<div itemscope itemtype="https://schema.org/Recipe"><span itemprop=name>Missing end</span>',
  ])("rejects unsupported or incomplete markup %s", (html) => {
    expect(pageRecipe(html)).toBeUndefined();
  });
});
