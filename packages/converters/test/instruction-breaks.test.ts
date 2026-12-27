import { gzipSync, strToU8, zipSync } from "fflate";
import { expect, test } from "vitest";
import { fromPaprika, fromSchemaOrg } from "../src/index.ts";

const source = { retrieved: "2026-12-19" };
const instructions =
  'Fold <em>gently</em>.<br class="step">Chill.<Br data-label="2 > 1" />' +
  'Unmold.<BR hidden><br class="end">&nbsp;<br />Serve <br-label>cold</br-label>.';

const expected = {
  maturity: "L0",
  nodes: [
    { id: "step-1", kind: "op", text: "Fold gently.", provenance: { spans: ["src-mousse step 1"] } },
    { id: "step-2", kind: "op", text: "Chill.", after: ["step-1"], provenance: { spans: ["src-mousse step 2"] } },
    { id: "step-3", kind: "op", text: "Unmold.", after: ["step-2"], provenance: { spans: ["src-mousse step 3"] } },
    {
      id: "step-4",
      kind: "op",
      text: "Serve cold.",
      after: ["step-3"],
      provenance: { spans: ["src-mousse step 4"] },
    },
  ],
  outputs: { out: { from: "step-4" } },
};

test("fromSchemaOrg splits attributed breaks into ordered nonblank steps and keeps inline text together", () => {
  const recipe = { "@type": "Recipe", name: "Mousse", recipeIngredient: ["cream"], recipeInstructions: instructions };
  expect(fromSchemaOrg(recipe, source).implementations).toMatchObject([expected]);
});

test("fromPaprika preserves the step chain and source spans across attributed breaks", () => {
  const recipe = { name: "Mousse", ingredients: "cream", directions: instructions };
  const archive = zipSync({ "mousse.paprikarecipe": gzipSync(strToU8(JSON.stringify(recipe))) });
  const { bundles, skipped } = fromPaprika(archive, source);
  expect(skipped).toEqual([]);
  expect(bundles).toMatchObject([{ implementations: [expected] }]);
});
