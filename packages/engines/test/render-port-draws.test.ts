import { describe, expect, it } from "vitest";
import { Bundle, FORMAT } from "@honestonions/recipe-schema";
import { buildLibrary, expand } from "../src/core/index.ts";
import { renderExpansion } from "../src/render/index.ts";

const lib = buildLibrary([
  Bundle.parse({
    format: FORMAT,
    products: [
      { id: "stock", name: "stock" },
      { id: "sauce", name: "sauce" },
    ],
    implementations: [
      {
        id: "sauce",
        produces: [{ port: "out", product: "sauce" }],
        params: { batch: { kind: "scale", default: "100 g" } },
        nodes: [
          { id: "stock", kind: "input", product: "stock", qty: "100 g" },
          {
            id: "sauce",
            kind: "op",
            technique: "simmer",
            text: "Simmer {stock}.",
            in: ["stock"],
            out: { liquid: {} },
          },
          {
            id: "reduce",
            kind: "op",
            technique: "boil",
            text: "Boil {sauce}.",
            in: [{ from: "sauce.liquid", qty: "20 g" }],
          },
          {
            id: "finish",
            kind: "op",
            technique: "stir",
            text: "Stir in {sauce}.",
            in: ["reduce", { from: "sauce.liquid", qty: "remainder" }],
          },
        ],
        outputs: { out: { from: "finish" } },
      },
    ],
  }),
]);

describe("draws from a named output port in cooking instructions", () => {
  it.each([
    { scale: "default", options: {}, draw: "20 g", stock: "100 g" },
    { scale: "double", options: { params: { batch: "200 g" } }, draw: "40 g", stock: "200 g" },
  ])("shows the measured draw, remainder and whole input at $scale scale", ({ options, draw, stock }) => {
    const exp = expand(lib, "sauce", options);
    expect(lib.issues).toEqual([]);
    expect(exp.issues).toEqual([]);
    const text = renderExpansion(exp, lib);
    expect(text).toContain(`Simmer ${stock} stock.`);
    expect(text).toContain(`Boil ${draw} of the sauce.`);
    expect(text).toContain("Stir in the rest of the sauce.");
  });
});
