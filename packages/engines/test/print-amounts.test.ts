import { productId, techniqueId } from "./references.ts";
import { describe, expect, it } from "vitest";
import { Bundle, FORMAT, parseQuantity } from "@honestonions/recipe-schema";
import { buildLibrary, expand } from "../src/core/index.ts";
import { renderPrint } from "../src/render/index.ts";

const lib = buildLibrary([
  Bundle.parse({
    format: FORMAT,
    products: [
      { id: productId("water"), slug: "water", name: "water" },
      { id: productId("garlic"), slug: "garlic", name: "garlic" },
      { id: productId("stock"), slug: "stock", name: "stock" },
    ],
    implementations: [
      {
        id: "make-stock",
        name: "Stock",
        produces: [{ port: "out", product: productId("stock") }],
        params: { batch: { kind: "scale", default: "100 g" } },
        nodes: [
          { id: "first", kind: "input", product: productId("water"), qty: "60 g" },
          { id: "second", kind: "input", product: productId("water"), qty: "40 g" },
          {
            id: "mix",
            kind: "op",
            technique: techniqueId("stir"),
            text: "Combine {first} and {second}.",
            in: ["first", "second"],
          },
        ],
        outputs: { out: { from: "mix" } },
      },
      {
        id: "two-portions",
        name: "Two portions",
        produces: [
          { port: "first", product: productId("stock") },
          { port: "second", product: productId("stock") },
        ],
        params: {},
        nodes: [
          {
            id: "first",
            kind: "use",
            product: productId("stock"),
            qty: "40 g",
            measured: "after",
            select: { implementation: "make-stock" },
          },
          {
            id: "second",
            kind: "use",
            product: productId("stock"),
            qty: "60 g",
            measured: "after",
            select: { implementation: "make-stock" },
          },
        ],
        outputs: { first: { from: "first" }, second: { from: "second" } },
      },
      {
        id: "season",
        name: "Seasoned water",
        produces: [{ port: "out", product: productId("stock") }],
        params: {},
        nodes: [
          {
            id: "water",
            kind: "input",
            product: productId("water"),
            qty: "~9/10 [cup_us]",
          },
          { id: "garlic", kind: "input", product: productId("garlic"), qty: "3 {clove}" },
          {
            id: "mix",
            kind: "op",
            technique: techniqueId("stir"),
            text: "Stir {garlic} into {water}.",
            in: ["garlic", "water"],
          },
        ],
        outputs: { out: { from: "mix" } },
      },
    ],
  }),
]);

function print(id: string): string {
  const exp = expand(lib, id);
  expect(lib.issues).toEqual([]);
  expect(exp.issues).toEqual([]);
  return renderPrint(exp, lib);
}

describe("printable amounts", () => {
  it("merges repeated ingredients within one component", () => {
    const text = print("make-stock");
    expect(text).toMatchInlineSnapshot(`
      "Stock

      Ingredients

      Stock
      - 100 g water

      Method
      1. Combine 60 g water and 40 g water."
    `);
  });

  it("uses kitchen fractions and plural named units", () => {
    const text = print("season");
    expect(text).toContain("about ⅞ cup");
    expect(text).toContain("3 cloves garlic");
    expect(text).not.toContain("3 clove garlic");
  });

  it("calculates each of three portions against the original batch", () => {
    const exp = expand(lib, "two-portions");
    const batch = exp.batches[0];
    const template = exp.nodes.find((n) => n.batch);
    if (!batch || !template || template.node.kind !== "use") throw new Error("Missing batch");
    const node = { ...template.node, measured: "before" as const };
    const members = ["40 g", "30 g", "30 g"].map((amount, index) => ({
      path: "share" + String(index),
      demand: parseQuantity(amount),
      state: {},
    }));
    const nodes = members.map(({ path, demand }) => ({ ...template, node, path, qty: demand }));
    const text = renderPrint({ ...exp, nodes, batches: [{ ...batch, members, made: parseQuantity("100 g") }] }, lib);
    expect(text).toContain("40% of the original batch");
    expect(text).toContain("30% of the original batch");
    expect(text).toContain("Use all the remaining stock");
  });
  it("makes a shared batch once and identifies both portions", () => {
    const exp = expand(lib, "two-portions");

    expect(exp.issues).toEqual([]);
    expect(exp.batches).toHaveLength(1);

    const text = renderPrint(exp, lib);
    expect(text.match(/Combine /g)).toHaveLength(1);
    expect(text.match(/^- 100 g water$/gm)).toHaveLength(1);
    expect(text).toContain("Take out 40 g");
    expect(text).toContain("Take out 60 g");
  });

  it("respects the cook's choice to prepare separate batches", () => {
    const exp = expand(lib, "two-portions", {
      choose: { "batch:make-stock": "separate" },
    });

    expect(exp.issues).toEqual([]);
    expect(exp.batches).toHaveLength(0);

    const text = renderPrint(exp, lib);
    expect(text.match(/Combine /g)).toHaveLength(2);
    expect(text).not.toContain("Take out");
  });
});
