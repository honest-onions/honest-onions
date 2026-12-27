import { gzipSync, strToU8, zipSync } from "fflate";
import { expect, test } from "vitest";
import { fromPaprika, fromSchemaOrg } from "../src/index.ts";

const source = { retrieved: "2026-12-19" };
const cases = [
  {
    rule: "splits at an attributed break and keeps inline text together",
    instructions: 'Fold <em>gently</em>.<br class="step">Chill.',
  },
  {
    rule: "recognizes a mixed-case self-closing break with a quoted greater-than sign",
    instructions: 'Fold gently.<Br data-label="2 > 1" />Chill.',
  },
  {
    rule: "splits at a break with a boolean attribute",
    instructions: "Fold gently.<BR hidden>Chill.",
  },
  {
    rule: "drops blank steps between consecutive breaks and ignores tags named like br",
    instructions: 'Fold <br-label>gently</br-label>.<BR hidden><br class="end">&nbsp;<br />Chill.',
  },
  {
    rule: "keeps an apostrophe in an inline comment out of the step text",
    instructions: "Fold <!-- don't overmix -->gently.<br>Chill.",
  },
  {
    rule: "ignores a break inside a double-quoted attribute",
    instructions: 'Fold <span data-tip="A<br hidden>B">gently</span>.<br>Chill.',
  },
  {
    rule: "ignores line breaks and markup inside a single-quoted attribute",
    instructions: "Fold <span title='A > B\n<br/>C'>gently</span>.<br class='step'/>Chill.",
  },
];

const expected = {
  maturity: "L0",
  nodes: [
    { id: "step-1", kind: "op", text: "Fold gently.", provenance: { spans: ["src-mousse step 1"] } },
    { id: "step-2", kind: "op", text: "Chill.", after: ["step-1"], provenance: { spans: ["src-mousse step 2"] } },
  ],
  outputs: { out: { from: "step-2" } },
};

test.each(cases)("fromSchemaOrg $rule", ({ instructions }) => {
  const recipe = { "@type": "Recipe", name: "Mousse", recipeIngredient: ["cream"], recipeInstructions: instructions };
  expect(fromSchemaOrg(recipe, source).implementations).toMatchObject([expected]);
});

test.each(cases)("fromPaprika $rule", ({ instructions }) => {
  const recipe = { name: "Mousse", ingredients: "cream", directions: instructions };
  const archive = zipSync({ "mousse.paprikarecipe": gzipSync(strToU8(JSON.stringify(recipe))) });
  const { bundles, skipped } = fromPaprika(archive, source);
  expect(skipped).toEqual([]);
  expect(bundles).toMatchObject([{ implementations: [expected] }]);
});
