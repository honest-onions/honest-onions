import { describe, expect, test } from "vitest";
import { findRecipes, jsonLdBlocks } from "../src/index.ts";

const recipe = { "@type": "Recipe", name: "Plum ice" };
const valid = `<script type="application/ld+json">${JSON.stringify(recipe)}</script>`;
const decoy = '{"@type":"Recipe","name":"Decoy"}';

describe("jsonLdBlocks", () => {
  test.each([
    'data-type="application/ld+json"',
    'type="text/plain" data-type="application/ld+json"',
    `title='example type="application/ld+json"'`,
    'type="application/ld+json-extra"',
    "type=application/ld+json2",
    "type='application/ld+json other'",
    'type="application/ld+json\u00a0"',
  ])("ignores a misleading script with %s before the page's Recipe", (attributes) => {
    const html = `<script ${attributes}>${decoy}</script>${valid}`;
    expect(findRecipes(jsonLdBlocks(html))).toEqual([recipe]);
  });

  test.each(["textarea", "title", "style"])("keeps the Recipe after a literal <script> in %s", (element) => {
    const html = `<${element}><script></${element}>${valid}`;
    expect(jsonLdBlocks(html)).toEqual([recipe]);
  });

  test.each(["textarea", "title", "style"])("ignores a complete example script in %s", (element) => {
    const html = `<${element} class="example"><script type=application/ld+json>${decoy}</script></${element.toUpperCase()}>${valid}`;
    expect(jsonLdBlocks(html)).toEqual([recipe]);
  });

  test.each(["<!-- <script> -->", '<div title="<script>"></div>', '<script>const example = "<!--";</script>'])(
    "keeps the next Recipe visible after %s",
    (prefix) => {
      expect(jsonLdBlocks(prefix + valid)).toEqual([recipe]);
    },
  );

  test.each(["<style />", '<style type="text/css"/>', "<title/>", "<script />"])(
    "keeps a Recipe after self-closing %s in inline SVG",
    (element) => {
      expect(jsonLdBlocks(`<svg viewBox="0 0 10 10"><svg />${element}</svg>${valid}`)).toEqual([recipe]);
    },
  );

  test("a trailing slash on an unquoted SVG attribute belongs to its value", () => {
    expect(jsonLdBlocks(`<svg data-base=/icons/><style /></svg>${valid}`)).toEqual([recipe]);
  });

  test("an HTML style still consumes raw text after an SVG closes", () => {
    const html = `<svg><style /></svg><style />${valid}</style>${valid}`;
    expect(jsonLdBlocks(html)).toEqual([recipe]);
  });

  test("ignores a commented-out Recipe without stripping comment text from JSON", () => {
    const html = `<!-- ${valid} --><script type=application/ld+json>{"name":"<!-- ice -->"}</script>`;
    expect(jsonLdBlocks(html)).toEqual([{ name: "<!-- ice -->" }]);
  });

  test("allows quoted punctuation, ASCII whitespace and media type parameters", () => {
    const html = '<script title="2 > 1" type=" \tapplication/ld+json ; charset=utf-8">{"@type":"Recipe"}</script>';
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
