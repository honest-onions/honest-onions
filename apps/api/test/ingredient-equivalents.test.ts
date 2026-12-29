import { buildLibrary, expand } from "@honestonions/engines/core";
import { schedule } from "@honestonions/engines/schedule";
import { localReferenceId, Bundle, FORMAT, Version } from "@honestonions/recipe-schema";
import { expect, test } from "vitest";
import { CookTimelineSchema, cookSteps } from "../src/routes/cooks.ts";

const soup = Version.parse({
  format: FORMAT,
  implementation: {
    id: "soup",
    produces: [{ port: "out", product: localReferenceId("p", "soup") }],
    params: { volume: { kind: "scale", default: "1 [cup_us]" } },
    nodes: [
      {
        id: "onion",
        kind: "input",
        product: localReferenceId("p", "onion"),
        qty: "1 {onion}",
        equivalent: { qty: "~1 [cup_us]", measured: "after" },
      },
      { id: "basil", kind: "input", product: localReferenceId("p", "basil"), equivalent: { qty: "1 [tbs_us]" } },
      {
        id: "stock",
        kind: "input",
        product: localReferenceId("p", "stock"),
        qty: "1 [cup_us]",
        equivalent: { qty: "240 mL" },
      },
      {
        id: "simmer",
        kind: "op",
        technique: localReferenceId("t", "simmer"),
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
      products: ["soup", "onion", "basil", "stock"].map((id) => ({
        id: localReferenceId("p", id),
        slug: id,
        name: id,
      })),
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

test.each([
  { volume: "1 [cup_us]", total: "1 tbsp", salt: "1 pinch" },
  { volume: "8 [cup_us]", total: "8 tbsp", salt: "about ¼ tsp" },
])("Cook shows one shared total and applies pinch display to an equivalent at $volume", ({ volume, total, salt }) => {
  const version = Version.parse({
    ...soup,
    implementation: {
      ...soup.implementation,
      nodes: [
        ...soup.implementation.nodes,
        { id: "salt", kind: "input", product: localReferenceId("p", "salt-table"), equivalent: { qty: "1/2 {pinch}" } },
        {
          id: "finish",
          kind: "op",
          technique: localReferenceId("t", "stir"),
          text: "Stir in {basil} and {salt}.",
          time: { attention: "active", duration: "1 min" },
          in: ["simmer", "basil", "salt"],
        },
      ],
      outputs: { out: { from: "finish" } },
    },
  });
  const library = buildLibrary([
    Bundle.parse({
      format: FORMAT,
      products: [
        ...["soup", "onion", "basil", "stock"].map((id) => ({ id: localReferenceId("p", id), slug: id, name: id })),
        {
          id: localReferenceId("p", "salt-table"),
          slug: "salt-table",
          name: "table salt",
          conversions: [{ qty: "1 {pinch}", equals: "1/16 [tsp_us]" }],
        },
      ],
      implementations: [version.implementation],
    }),
  ]);
  const root = version.implementation.id;
  const params = { volume };
  const expansion = expand(library, root, { params });
  expect(expansion.issues).toEqual([]);
  const timeline = CookTimelineSchema.parse(schedule(expansion, library));
  expect(timeline.issues).toEqual([]);
  const steps = cookSteps({ library, root, version, issues: library.issues }, timeline, params, {});
  expect(steps[0]?.text).toContain(`Add basil. (${total} basil total across steps)`);
  expect(steps[0]?.ingredients).toContainEqual({ name: "basil", amount: null });
  expect(steps[0]?.additions).toEqual([{ from: "basil", name: "basil", amount: null }]);
  expect(steps[1]).toMatchObject({
    text: `Stir in basil and ${salt} table salt.`,
    ingredients: [
      { name: "basil", amount: null },
      { name: "table salt", amount: salt },
    ],
  });
});

test.each([
  { draw: { qty: "remainder" }, amount: "the rest", phrase: "the rest of the stock" },
  { draw: { qty: "remainder", as_needed: true }, amount: "up to the rest", phrase: "up to the rest of the stock" },
  { draw: { qty: "1/4 [cup_us]", as_needed: true }, amount: "up to ½ cup", phrase: "up to ½ cup of the stock" },
  { draw: { as_needed: true }, amount: "up to 2 cups", phrase: "up to 2 cups stock" },
])("Cook shows the stock equivalent once across a measured draw and $amount", ({ draw, amount, phrase }) => {
  const version = Version.parse({
    ...soup,
    implementation: {
      ...soup.implementation,
      nodes: [
        ...soup.implementation.nodes,
        {
          id: "finish",
          kind: "op",
          technique: localReferenceId("t", "simmer"),
          text: "Add {stock}.",
          time: { attention: "passive", duration: "5 min" },
          in: ["simmer", { from: "stock", ...draw, interject: { at: "2 min" } }],
        },
      ],
      outputs: { out: { from: "finish" } },
    },
  });
  const library = buildLibrary([
    Bundle.parse({
      format: FORMAT,
      products: ["soup", "onion", "basil", "stock"].map((id) => ({
        id: localReferenceId("p", id),
        slug: id,
        name: id,
      })),
      implementations: [version.implementation],
    }),
  ]);
  const root = version.implementation.id;
  const params = { volume: "2 [cup_us]" };
  const expansion = expand(library, root, { params });
  expect(expansion.issues).toEqual([]);
  const timeline = CookTimelineSchema.parse(schedule(expansion, library));
  expect(timeline.issues).toEqual([]);
  const steps = cookSteps({ library, root, version, issues: library.issues }, timeline, params, {});
  expect(steps[0]?.text).toContain(
    "with 1 cup of the stock. Add 2 tbsp basil. (2 cups stock (480 ml) total across steps)",
  );
  expect(
    steps
      .map((step) => step.text)
      .join("\n")
      .match(/480 ml/g),
  ).toHaveLength(1);
  expect(steps[0]?.ingredients).toContainEqual({ name: "stock", amount: "1 cup" });
  expect(steps[1]).toMatchObject({
    text: `Add ${phrase}.`,
    ingredients: [{ name: "stock", amount }],
    additions: [{ from: "stock", name: "stock", amount }],
  });
});
