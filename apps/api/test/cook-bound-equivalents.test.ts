import { buildLibrary, expand } from "@honestonions/engines/core";
import { schedule } from "@honestonions/engines/schedule";
import { Bundle, FORMAT, Version } from "@honestonions/recipe-schema";
import { expect, test } from "vitest";
import { CookTimelineSchema, cookSteps } from "../src/routes/cooks.ts";

test.each(["bound", "nested", "mixed"])("Cook shows the parent oil total once across %s draws", (scenario) => {
  const recipe = {
    produces: [{ port: "out", product: "dressing" }],
    params: { yield: { kind: "scale", default: "100 g" } },
  };
  const inputs = ["base", "finish"].map((id) => ({ id, kind: "input", product: "oil", open: true }));
  const time = { attention: "active", duration: "1 min" };
  const child = {
    ...recipe,
    id: "make-dressing",
    nodes: [...inputs, { id: "mix", kind: "op", technique: "mix", text: "Mix.", time, in: ["base", "finish"] }],
    outputs: { out: { from: "mix" } },
  };
  const use = { id: "batch", kind: "use", product: "dressing", qty: "100 g", measured: "after" };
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
        { id: "oil", kind: "input", product: "oil", qty: "80 g", equivalent: { qty: "6 [tbs_us]" } },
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
                technique: "stir",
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
  const library = buildLibrary([
    Bundle.parse({
      format: FORMAT,
      products: ["oil", "dressing"].map((id) => ({ id, name: id })),
      implementations: [child, wrapper, version.implementation],
    }),
  ]);
  expect(library.issues).toEqual([]);
  const root = version.implementation.id;
  const expansion = expand(library, root);
  expect(expansion.issues).toEqual([]);
  const timeline = CookTimelineSchema.parse(schedule(expansion, library));
  expect(timeline.issues).toEqual([]);
  const steps = cookSteps({ library, root, version, issues: library.issues }, timeline, {}, {});
  expect(steps.map((step) => step.text)).toEqual([
    "Mix. (80 g oil (6 tbsp) total across steps)",
    ...(mixed ? ["Stir in the rest of the oil."] : []),
  ]);
});
