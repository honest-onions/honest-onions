import { buildLibrary, expand } from "@honestonions/engines/core";
import { schedule } from "@honestonions/engines/schedule";
import { localReferenceId, Bundle, FORMAT, Version } from "@honestonions/recipe-schema";
import { expect, test } from "vitest";
import { CookTimelineSchema, cookSteps } from "../src/routes/cooks.ts";

const recipe = {
  produces: [{ port: "out", product: localReferenceId("p", "dressing") }],
  params: { yield: { kind: "scale", default: "100 g" } },
};
const time = { attention: "active", duration: "1 min" };
const use = { id: "batch", kind: "use", product: localReferenceId("p", "dressing"), qty: "100 g", measured: "after" };

test.each(["bound", "nested", "mixed"])("Cook shows the parent oil total once across %s draws", (scenario) => {
  const inputs = ["base", "finish"].map((id) => ({
    id,
    kind: "input",
    product: localReferenceId("p", "oil"),
    open: true,
  }));
  const child = {
    ...recipe,
    id: "make-dressing",
    nodes: [
      ...inputs,
      { id: "mix", kind: "op", technique: localReferenceId("t", "mix"), text: "Mix.", time, in: ["base", "finish"] },
    ],
    outputs: { out: { from: "mix" } },
  };
  const wrapper = {
    ...recipe,
    id: "wrapper",
    nodes: [
      ...inputs,
      {
        ...use,
        select: { implementation: child.id },
        bind: { base: { from: "base" }, finish: { from: "finish" } },
      },
    ],
    outputs: { out: { from: "batch" } },
  };
  const mixed = scenario === "mixed";
  const version = Version.parse({
    format: FORMAT,
    implementation: {
      ...recipe,
      id: "parent",
      nodes: [
        {
          id: "oil",
          kind: "input",
          product: localReferenceId("p", "oil"),
          qty: "80 g",
          equivalent: { qty: "6 [tbs_us]" },
        },
        {
          ...use,
          select: { implementation: scenario === "nested" ? wrapper.id : child.id },
          bind: {
            base: { from: "oil", qty: "50 %" },
            finish: { from: "oil", qty: mixed ? "25 %" : "remainder" },
          },
        },
        ...(mixed
          ? [
              {
                id: "stir",
                kind: "op",
                technique: localReferenceId("t", "stir"),
                text: "Stir in {oil}.",
                time,
                in: ["batch", { from: "oil", qty: "remainder" }],
              },
            ]
          : []),
      ],
      outputs: { out: { from: mixed ? "stir" : "batch" } },
    },
    parents: [],
    lock: {},
  });
  expect(stepTexts(version, child, wrapper)).toEqual([
    "Mix. (80 g oil (6 tbsp) total across steps)",
    ...(mixed ? ["Stir in the rest of the oil."] : []),
  ]);
});

test.each([
  { base: { from: "oil" }, expected: "Mix oil. (6 tbsp oil)" },
  { base: { from: "oil", qty: "50 %" }, expected: "Mix oil." },
])("Cook shows the parent's equivalent only for a whole input bound via $base", ({ base, expected }) => {
  const child = {
    ...recipe,
    id: "make-dressing",
    nodes: [
      { id: "base", kind: "input", product: localReferenceId("p", "oil"), open: true },
      { id: "mix", kind: "op", technique: localReferenceId("t", "mix"), text: "Mix {base}.", time, in: ["base"] },
    ],
    outputs: { out: { from: "mix" } },
  };
  const version = Version.parse({
    format: FORMAT,
    implementation: {
      ...recipe,
      id: "parent",
      nodes: [
        { id: "oil", kind: "input", product: localReferenceId("p", "oil"), equivalent: { qty: "6 [tbs_us]" } },
        { ...use, select: { implementation: child.id }, bind: { base } },
      ],
      outputs: { out: { from: "batch" } },
    },
    parents: [],
    lock: {},
  });
  expect(stepTexts(version, child)).toEqual([expected]);
});

function stepTexts(version: Version, ...children: unknown[]): string[] {
  const library = buildLibrary([
    Bundle.parse({
      format: FORMAT,
      products: ["oil", "dressing"].map((id) => ({ id: localReferenceId("p", id), slug: id, name: id })),
      implementations: [...children, version.implementation],
    }),
  ]);
  expect(library.issues).toEqual([]);
  const root = version.implementation.id;
  const expansion = expand(library, root);
  expect(expansion.issues).toEqual([]);
  const timeline = CookTimelineSchema.parse(schedule(expansion, library));
  expect(timeline.issues).toEqual([]);
  const steps = cookSteps({ library, root, version, issues: library.issues }, timeline, {}, {});
  return steps.map((step) => step.text);
}
