import { Bundle, type ChoiceNode, FORMAT, type Node, type UseOption } from "@honestonions/recipe-schema";
import { describe, expect, it } from "vitest";
import { type Resolved, allergens, buildLibrary, expand, graphIssues, interfaceDiff } from "../src/core/index.ts";

const oil = { product: "oil", qty: "10 g" };
const required: Node = { id: "fat", kind: "input", ...oil };

function fat(rich = "oil", defaultFat = "light"): ChoiceNode {
  return {
    id: "fat",
    kind: "choice",
    default: defaultFat,
    options: { light: oil, rich: { product: rich, qty: "10 g" } },
  };
}

function recipe(id: string, product: string, node: Node) {
  return {
    id,
    produces: [{ port: "out", product }],
    params: { batch: { kind: "scale", default: "10 g" } },
    nodes: [node],
    outputs: { out: { from: node.id } },
  };
}

function dish(
  second: Node,
  { first = fat(), fixed = [], defaultSauce = "first" }: { first?: Node; fixed?: string[]; defaultSauce?: string } = {},
): Resolved {
  const use = (implementation: string) => ({
    product: "sauce",
    qty: "10 g",
    measured: "after",
    select: { implementation },
  });
  const bundle = Bundle.parse({
    format: FORMAT,
    products: [
      { id: "dish", name: "Dish" },
      { id: "sauce", name: "Sauce" },
      { id: "oil", name: "Oil" },
      { id: "olive-oil", name: "Olive oil" },
      { id: "pecan", name: "Pecan", allergens: ["tree-nut"] },
    ],
    implementations: [
      recipe("first-sauce", "sauce", first),
      recipe("second-sauce", "sauce", second),
      recipe("oil-prep", "oil", required),
      {
        id: "dish",
        produces: [{ port: "out", product: "dish" }],
        params: {},
        nodes: [
          {
            id: "sauce",
            kind: "choice",
            default: defaultSauce,
            options: { first: use("first-sauce"), second: use("second-sauce") },
          },
          ...fixed.map((id) => ({ id, kind: "use", ...use("second-sauce"), choose: { fat: "light" } })),
          { id: "mix", kind: "op", technique: "mix", in: ["sauce", ...fixed], text: "Mix." },
        ],
        outputs: { out: { from: "mix" } },
      },
    ],
  });
  const lib = buildLibrary([bundle]);
  expect(lib.issues).toEqual([]);
  for (const impl of bundle.implementations) expect(graphIssues(impl)).toEqual([]);
  return { lib, id: "dish" };
}

function resolve({ lib, id }: Resolved, choose: Record<string, string>) {
  const exp = expand(lib, id, { choose });
  expect(exp.issues).toEqual([]);
  return {
    allergens: [...allergens(exp, lib)],
    batches: exp.batches,
    selection: exp.selections.find((s) => s.at === "sauce/fat"),
    product: exp.nodes.find((n) => n.path === "sauce/fat")?.product,
  };
}

const compatible = { compatibility: "compatible", reasons: [] };

describe("interfaceDiff under different sauce choices at the same path", () => {
  it.each([false, true])("finds an allergen only in the second sauce's rich option (shared batch %s)", (shared) => {
    const fixed = shared ? ["left", "right"] : [];
    const before = dish(fat(), { fixed });
    const after = dish(fat("pecan"), { fixed });
    const secondRich = { sauce: "second", "sauce/fat": "rich" };
    const defaults = resolve(after, {});
    const second = resolve(after, { sauce: "second" });
    expect(defaults.allergens).toEqual([]);
    expect(second.allergens).toEqual([]);
    if (shared) {
      expect(defaults.batches).toMatchObject([
        { path: "batch:second-sauce", members: [{ path: "left" }, { path: "right" }] },
      ]);
      expect(second.batches).toMatchObject([
        { path: "batch:second-sauce", members: [{ path: "sauce" }, { path: "left" }, { path: "right" }] },
      ]);
    }
    expect(resolve(after, { "sauce/fat": "rich" }).allergens).toEqual([]);
    expect(resolve(before, secondRich).allergens).toEqual([]);
    expect(resolve(after, secondRich).allergens).toEqual([["tree-nut", ["pecan"]]]);

    expect(interfaceDiff(before, after)).toEqual({
      compatibility: "breaking",
      reasons: [{ part: "allergens", at: "tree-nut", reason: expect.stringContaining("option") }],
    });
  });

  it.each([false, true])("keeps allergen removal and self-comparisons compatible (shared batch %s)", (shared) => {
    const fixed = shared ? ["left", "right"] : [];
    const before = dish(fat(), { fixed });
    const after = dish(fat("pecan"), { fixed });
    expect(interfaceDiff(after, before)).toEqual(compatible);
    expect(interfaceDiff(before, before)).toEqual(compatible);
    expect(interfaceDiff(after, after)).toEqual(compatible);
  });

  it("compares a new choice with the required fat in the selected sauce", () => {
    const first = required;
    const before = dish(required, { first });
    const changed = dish(fat("olive-oil", "rich"), { first });
    const preserved = dish(fat("olive-oil"), { first });
    const second = { sauce: "second" };
    expect(resolve(before, second).product).toBe("oil");
    expect(resolve(changed, second).product).toBe("olive-oil");
    expect(resolve(preserved, second).product).toBe("oil");
    expect(interfaceDiff(before, preserved)).toEqual(compatible);
    expect(interfaceDiff(before, changed)).toEqual({
      compatibility: "breaking",
      reasons: [{ part: "choice", at: "sauce/fat", reason: expect.stringContaining("default") }],
    });
  });

  it("compares the Product even when the required fat or the new default expands into a sub-recipe", () => {
    const prepared: UseOption = { ...oil, measured: "after", select: { implementation: "oil-prep" } };
    const made = dish({ id: "fat", kind: "use", ...prepared });
    const preserved = dish({ ...fat(), options: { light: prepared, rich: oil } });
    const changed = dish(fat("olive-oil", "rich"));
    const second = { sauce: "second" };
    for (const side of [made, preserved]) {
      expect(resolve(side, second).selection).toMatchObject({ product: "oil", impl: "oil-prep" });
    }
    expect(resolve(changed, second).product).toBe("olive-oil");
    expect(interfaceDiff(dish(required), preserved)).toEqual(compatible);
    expect(interfaceDiff(made, changed)).toEqual({
      compatibility: "breaking",
      reasons: [{ part: "choice", at: "sauce/fat", reason: expect.stringContaining("default") }],
    });
  });

  const extra = { ...fat(), options: { ...fat().options, extra: oil } };

  it("reports removal of a fat option offered only by the second sauce", () => {
    const before = dish(extra);
    const after = dish(fat());
    expect(resolve(before, { sauce: "second", "sauce/fat": "extra" }).product).toBe("oil");
    expect(interfaceDiff(after, before)).toEqual(compatible);
    expect(interfaceDiff(before, after)).toEqual({
      compatibility: "breaking",
      reasons: [{ part: "choice", at: "sauce/fat", reason: expect.stringContaining("extra") }],
    });
  });

  it("keeps each sauce's fat options when only the default sauce changes", () => {
    expect(interfaceDiff(dish(extra), dish(extra, { defaultSauce: "second" }))).toEqual({
      compatibility: "breaking",
      reasons: [{ part: "choice", at: "sauce", reason: expect.stringContaining("default") }],
    });
  });

  it("reports a change to only the second sauce's default fat", () => {
    expect(interfaceDiff(dish(fat()), dish(fat("oil", "rich")))).toEqual({
      compatibility: "breaking",
      reasons: [{ part: "choice", at: "sauce/fat", reason: expect.stringContaining("default") }],
    });
  });

  it("reports the changed default at the member path when the second sauce stops sharing a batch", () => {
    const fixed = ["left"];
    const before = dish(fat(), { fixed });
    const after = dish(fat("oil", "rich"), { fixed });
    const second = { sauce: "second" };
    expect(resolve(before, second).batches).toMatchObject([
      { path: "batch:second-sauce", members: [{ path: "sauce" }, { path: "left" }] },
    ]);
    expect(resolve(after, second).batches).toEqual([]);
    expect(interfaceDiff(before, after)).toEqual({
      compatibility: "breaking",
      reasons: [{ part: "choice", at: "sauce/fat", reason: expect.stringContaining("default") }],
    });
  });
});
