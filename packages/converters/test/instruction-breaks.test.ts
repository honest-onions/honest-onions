import { gzipSync, strToU8, zipSync } from "fflate";
import { expect, test } from "vitest";
import { fromPaprika, fromSchemaOrg } from "../src/index.ts";

const source = { retrieved: "2026-12-19" };

function steps(first: string, second: string) {
  return {
    maturity: "L0",
    nodes: [
      { id: "step-1", kind: "op", text: first, provenance: { spans: ["src-mousse step 1"] } },
      { id: "step-2", kind: "op", text: second, after: ["step-1"], provenance: { spans: ["src-mousse step 2"] } },
    ],
    outputs: { out: { from: "step-2" } },
  };
}

const foldAndChill = steps("Fold gently.", "Chill.");
const cases = [
  {
    rule: "splits at an attributed break and keeps inline text together",
    instructions: 'Fold <em>gently</em>.<br class="step">Chill.',
    expected: foldAndChill,
  },
  {
    rule: "recognizes a mixed-case self-closing break with a quoted greater-than sign",
    instructions: 'Fold gently.<Br data-label="2 > 1" />Chill.',
    expected: foldAndChill,
  },
  {
    rule: "splits at a break with a boolean attribute",
    instructions: "Fold gently.<BR hidden>Chill.",
    expected: foldAndChill,
  },
  {
    rule: "drops blank steps between consecutive breaks and ignores tags named like br",
    instructions: 'Fold <br-label>gently</br-label>.<BR hidden><br class="end">&nbsp;<br />Chill.',
    expected: foldAndChill,
  },
  {
    rule: "keeps an apostrophe in an inline comment out of the step text",
    instructions: "Fold <!-- don't overmix -->gently.<br>Chill.",
    expected: foldAndChill,
  },
  {
    rule: "ignores a break inside a double-quoted attribute",
    instructions: 'Fold <span data-tip="A<br hidden>B">gently</span>.<br>Chill.',
    expected: foldAndChill,
  },
  {
    rule: "ignores line breaks and markup inside a single-quoted attribute",
    instructions: "Fold <span title='A > B\n<br/>C'>gently</span>.<br class='step'/>Chill.",
    expected: foldAndChill,
  },
  {
    rule: "keeps an escaped attributed break literal",
    instructions: 'A&lt;br class="x"&gt;B<br>C',
    expected: steps('A<br class="x">B', "C"),
  },
  {
    rule: "ignores markup and attributed breaks inside a comment",
    instructions: "A<!-- <b>old</b><br hidden> -->B<br>C",
    expected: steps("AB", "C"),
  },
];

test.each(cases)("fromSchemaOrg $rule", ({ instructions, expected }) => {
  const recipe = { "@type": "Recipe", name: "Mousse", recipeIngredient: ["cream"], recipeInstructions: instructions };
  expect(fromSchemaOrg(recipe, source).implementations).toMatchObject([expected]);
});

test.each(cases)("fromPaprika $rule", ({ instructions, expected }) => {
  const recipe = { name: "Mousse", ingredients: "cream", directions: instructions };
  const archive = zipSync({ "mousse.paprikarecipe": gzipSync(strToU8(JSON.stringify(recipe))) });
  const { bundles, skipped } = fromPaprika(archive, source);
  expect(skipped).toEqual([]);
  expect(bundles).toMatchObject([{ implementations: [expected] }]);
});
