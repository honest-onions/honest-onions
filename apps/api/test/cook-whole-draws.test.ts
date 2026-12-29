import { buildLibrary, expand } from "@honestonions/engines/core";
import { schedule } from "@honestonions/engines/schedule";
import { localReferenceId, Bundle, FORMAT, Version } from "@honestonions/recipe-schema";
import { expect, test } from "vitest";
import { CookTimelineSchema, cookSteps } from "../src/routes/cooks.ts";

const recipe = {
  produces: [{ port: "out", product: localReferenceId("p", "soup") }],
  params: { yield: { kind: "scale", default: "100 g" } },
};
const time = { attention: "passive", duration: "5 min" };

function steps(nodes: unknown[], from: string, params: Record<string, string>, ...children: unknown[]) {
  const version = Version.parse({
    format: FORMAT,
    implementation: { ...recipe, id: "parent", nodes, outputs: { out: { from } } },
    parents: [],
    lock: {},
  });
  const library = buildLibrary([
    Bundle.parse({
      format: FORMAT,
      products: ["soup", "stock", "oil"].map((id) => ({ id: localReferenceId("p", id), slug: id, name: id })),
      implementations: [...children, version.implementation],
    }),
  ]);
  expect(library.issues).toEqual([]);
  const root = version.implementation.id;
  const expansion = expand(library, root, { params });
  expect(expansion.issues).toEqual([]);
  const timeline = CookTimelineSchema.parse(schedule(expansion, library));
  expect(timeline.issues).toEqual([]);
  return cookSteps({ library, root, version, issues: library.issues }, timeline, params, {});
}

test.each([
  { qty: "1 [cup_us]", amount: "2 cups", suffix: " (480 ml)" },
  { qty: "16 [tbs_us]", amount: "32 tbsp", suffix: " (480 ml)" },
  { qty: "1/2 [cup_us]", amount: "1 cup", suffix: "" },
])(
  "Cook keeps the explicit draw of $qty and shows the equivalent only for the whole stock",
  ({ qty, amount, suffix }) => {
    const stock = {
      id: "stock",
      kind: "input",
      product: localReferenceId("p", "stock"),
      qty: "1 [cup_us]",
      equivalent: { qty: "240 mL" },
    };
    const simmer = {
      id: "simmer",
      kind: "op",
      technique: localReferenceId("t", "simmer"),
      text: "Add {stock}.",
      time,
      in: [{ from: "stock", qty, interject: { at: "2 min" } }],
    };
    expect(steps([stock, simmer], "simmer", { yield: "200 g" })).toMatchObject([
      {
        text: `Add ${amount} of the stock${suffix}.`,
        ingredients: [{ name: "stock", amount: amount + suffix }],
        additions: [{ from: "stock", name: "stock", amount: amount + suffix }],
      },
    ]);
  },
);

test.each([
  ["1 [cup_us]", "100 %", true],
  ["1 [cup_us]", "50 %", false],
  ["1 [cup_us] + 1 [tbs_us]", "1 [cup_us] + 1 [tbs_us]", true],
  ["1 [cup_us] + 1 [tbs_us]", "17 [tbs_us]", true],
  ["1-2 [cup_us]", "16-32 [tbs_us]", true],
  ["1-2 [cup_us]", "16-24 [tbs_us]", false],
  ["1-2 [cup_us]", "1 [cup_us]", false],
  ["1-2 [cup_us]", "1-2 [cup_us]", true],
] as const)("Cook distinguishes a draw of %s from %s", (source, qty, whole) => {
  const stock = {
    id: "stock",
    kind: "input",
    product: localReferenceId("p", "stock"),
    qty: source,
    equivalent: { qty: "240 mL" },
  };
  const simmer = {
    id: "simmer",
    kind: "op",
    technique: localReferenceId("t", "simmer"),
    text: "Add {stock}.",
    time,
    in: [{ from: "stock", qty }],
  };
  const [step] = steps([stock, simmer], "simmer", { yield: "200 g" });
  expect(step!.text.includes("480 ml")).toBe(whole);
  expect(step!.ingredients[0]!.amount?.includes("480 ml")).toBe(whole);
});

test("taking half of a half-bound input does not take the whole equivalent", () => {
  const soup = {
    ...recipe,
    id: "make-soup",
    nodes: [
      {
        id: "base",
        kind: "input",
        product: localReferenceId("p", "oil"),
        open: true,
        equivalent: { qty: "6 [tbs_us]" },
      },
      {
        id: "mix",
        kind: "op",
        technique: localReferenceId("t", "mix"),
        text: "Mix {base}.",
        time,
        in: [{ from: "base", qty: "50 %" }],
      },
    ],
    outputs: { out: { from: "mix" } },
  };
  const oil = { id: "oil", kind: "input", product: localReferenceId("p", "oil"), qty: "80 g" };
  const batch = {
    id: "batch",
    kind: "use",
    product: localReferenceId("p", "soup"),
    qty: "100 g",
    measured: "after",
    select: { implementation: soup.id },
    bind: { base: { from: "oil", qty: "50 %" } },
  };
  const [step] = steps([oil, batch], "batch", {}, soup);
  expect(step!.text).not.toContain("6 tbsp");
});

test.each([
  { allocation: {}, child: {}, total: "80 g oil (6 tbsp)" },
  { allocation: { qty: "40 g" }, child: { equivalent: { qty: "3 [tbs_us]" } }, total: "40 g oil (3 tbsp)" },
])("a binding split across child steps labels only the $total allocation", ({ allocation, child, total }) => {
  const soup = {
    ...recipe,
    id: "make-soup",
    nodes: [
      { id: "base", kind: "input", product: localReferenceId("p", "oil"), open: true, ...child },
      {
        id: "heat",
        kind: "op",
        technique: localReferenceId("t", "heat"),
        text: "Heat the oil.",
        time,
        in: [{ from: "base", qty: "50 %" }],
      },
      {
        id: "mix",
        kind: "op",
        technique: localReferenceId("t", "mix"),
        text: "Mix.",
        time,
        in: ["heat", { from: "base", qty: "remainder" }],
      },
    ],
    outputs: { out: { from: "mix" } },
  };
  const oil = {
    id: "oil",
    kind: "input",
    product: localReferenceId("p", "oil"),
    qty: "80 g",
    equivalent: { qty: "6 [tbs_us]" },
  };
  const batch = {
    id: "batch",
    kind: "use",
    product: localReferenceId("p", "soup"),
    qty: "100 g",
    measured: "after",
    select: { implementation: soup.id },
    bind: { base: { from: "oil", ...allocation } },
  };
  expect(steps([oil, batch], "batch", {}, soup).map((step) => step.text)).toEqual([
    `Heat the oil. (${total} total across steps)`,
    "Mix.",
  ]);
});

const equivalent = { qty: "6 [tbs_us]" };
test.each([
  { parent: {}, child: { equivalent }, draw: {}, text: "Mix.", expected: "Mix. (6 tbsp oil)" },
  { parent: {}, child: { equivalent }, draw: {}, text: "Mix {base}.", expected: "Mix 6 tbsp oil." },
  { parent: { equivalent }, child: {}, draw: { qty: "80 g" }, text: "Mix.", expected: "Mix. (80 g oil (6 tbsp))" },
  { parent: { equivalent }, child: {}, draw: { qty: "40 g" }, text: "Mix.", expected: "Mix." },
])("Cook shows a bound equivalent once for $expected", ({ parent, child, draw, text, expected }) => {
  const soup = {
    ...recipe,
    id: "make-soup",
    nodes: [
      { id: "base", kind: "input", product: localReferenceId("p", "oil"), open: true, ...child },
      { id: "mix", kind: "op", technique: localReferenceId("t", "mix"), text, time, in: ["base"] },
    ],
    outputs: { out: { from: "mix" } },
  };
  const oil = { id: "oil", kind: "input", product: localReferenceId("p", "oil"), qty: "80 g", ...parent };
  const batch = {
    id: "batch",
    kind: "use",
    product: localReferenceId("p", "soup"),
    qty: "100 g",
    measured: "after",
    select: { implementation: soup.id },
    bind: { base: { from: "oil", ...draw } },
  };
  expect(steps([oil, batch], "batch", {}, soup)).toMatchObject([{ text: expected, ingredients: [] }]);
});
