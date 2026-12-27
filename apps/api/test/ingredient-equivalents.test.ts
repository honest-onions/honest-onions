import { buildLibrary, expand } from "@honestonions/engines/core";
import { schedule } from "@honestonions/engines/schedule";
import { Bundle, FORMAT, Version } from "@honestonions/recipe-schema";
import { expect, test } from "vitest";
import { CookTimelineSchema, cookSteps } from "../src/routes/cooks.ts";

const soup = Version.parse({
  format: FORMAT,
  implementation: {
    id: "soup",
    produces: [{ port: "out", product: "soup" }],
    params: { volume: { kind: "scale", default: "1 [cup_us]" } },
    nodes: [
      {
        id: "onion",
        kind: "input",
        product: "onion",
        qty: "1 {onion}",
        equivalent: { qty: "~1 [cup_us]", measured: "after" },
      },
      { id: "basil", kind: "input", product: "basil", equivalent: { qty: "1 [tbs_us]" } },
      { id: "stock", kind: "input", product: "stock", qty: "1 [cup_us]", equivalent: { qty: "240 mL" } },
      {
        id: "simmer",
        kind: "op",
        technique: "simmer",
        text: "Simmer {onion} with {stock}. Add {basil}.",
        time: { attention: "passive", duration: "5 min" },
        in: ["onion", { from: "stock", qty: "1/2 [cup_us]" }, { from: "basil", interject: { at: "2 min" } }],
      },
    ],
    outputs: { out: { from: "simmer" } },
  },
  parents: [],
  lock: {},
});

test("Cook shows the equivalent even without a primary quantity and keeps explicit portions separate", () => {
  const library = buildLibrary([
    Bundle.parse({
      format: FORMAT,
      products: ["soup", "onion", "basil", "stock"].map((id) => ({ id, name: id })),
      implementations: [soup.implementation],
    }),
  ]);
  const root = soup.implementation.id;
  const params = { volume: "2 [cup_us]" };
  const expansion = expand(library, root, { params });
  expect(expansion.issues).toEqual([]);
  const timeline = CookTimelineSchema.parse(schedule(expansion, library));
  expect(timeline.issues).toEqual([]);
  const steps = cookSteps({ library, root, version: soup, issues: library.issues }, timeline, params, {});
  expect(steps).toMatchObject([
    {
      text: "Simmer 2 onions (about 2 cups after prep) with 1 cup of the stock. Add 2 tbsp basil.",
      ingredients: [
        { name: "onion", amount: "2 onions (about 2 cups after prep)" },
        { name: "stock", amount: "1 cup" },
        { name: "basil", amount: "2 tbsp" },
      ],
      additions: [{ from: "basil", name: "basil", amount: "2 tbsp" }],
    },
  ]);
});
