import { describe, expect, test } from "vitest";
import { findRecipes, jsonLdBlocks } from "../src/index.ts";

describe("jsonLdBlocks", () => {
  test.each([
    'data-type="application/ld+json"',
    'type="text/plain" data-type="application/ld+json"',
    `title='example type="application/ld+json"'`,
    'type="application/ld+json-extra"',
    "type=application/ld+json2",
    "type='application/ld+json other'",
  ])("ignores a misleading script with %s before the page's Recipe", (attributes) => {
    const recipe = { "@type": "Recipe", name: "Plum ice" };
    const html = `
      <script ${attributes}>{"@type":"Recipe","name":"Decoy"}</script>
      <script type="application/ld+json">${JSON.stringify(recipe)}</script>`;
    expect(findRecipes(jsonLdBlocks(html))).toEqual([recipe]);
  });

  test("reads the media type before its parameters and skips quoted punctuation in other attributes", () => {
    const html = '<script title="2 > 1" type="application/ld+json; charset=utf-8">{"@type":"Recipe"}</script>';
    expect(jsonLdBlocks(html)).toEqual([{ "@type": "Recipe" }]);
  });

  test("keeps parseable blocks in order across malformed JSON and different attribute styles", () => {
    const html = `
      <script type="application/ld+json">{"@type":"WebSite"}</script>
      <script type="application/ld+json">{ not json</script>
      <SCRIPT data-x="1" Type = 'Application/LD+JSON'>{"@graph":[{"@type":"Recipe","name":"Pear ice"}]}</SCRIPT>
      <script defer type=application/ld+json id="last">{"@type":"Recipe","name":"Mint ice"}</script>`;
    expect(jsonLdBlocks(html)).toEqual([
      { "@type": "WebSite" },
      { "@graph": [{ "@type": "Recipe", name: "Pear ice" }] },
      { "@type": "Recipe", name: "Mint ice" },
    ]);
  });
});
