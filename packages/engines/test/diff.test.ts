import { productId, techniqueId } from "./references.ts";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Bundle, Implementation, canonicalForm, canonicalJson, parseStrictJson } from "@honestonions/recipe-schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type Recipe, applyDiff, buildLibrary, diff, merge, renderDiff, wrapLibrary } from "../src/core/index.ts";

const dir = join(import.meta.dirname, "../../../fixtures/recipes");
const lib = buildLibrary(
  readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => Bundle.parse(parseStrictJson(readFileSync(join(dir, f), "utf8")))),
);
const locks = wrapLibrary(lib).versions;
const recipes: Recipe[] = [...lib.implementations.values()].map((implementation) => ({
  implementation,
  lock: locks.get(implementation.id)?.version.lock ?? {},
}));

/** What `applyDiff(a, diff(a, b))` must give: `b` under `a`'s id. */
const expected = (a: Recipe, b: Recipe) =>
  canonicalJson({
    implementation: canonicalForm({ ...b.implementation, id: a.implementation.id }),
    lock: b.lock,
  });
const applied = (a: Recipe, b: Recipe) => canonicalJson(applyDiff(a, diff(a, b)));

const RUNS = { seed: 43, numRuns: 100 } as const;

const anyRecipe = fc.constantFrom(...recipes);
/**
 * A recipe with some nodes dropped and the rest reordered: not a valid recipe graph, but a valid document. Not an L0
 * recipe, whose schema fixes the order.
 */
const edited = fc.constantFrom(...recipes.filter((r) => r.implementation.maturity !== "L0")).chain((r) =>
  fc.shuffledSubarray(r.implementation.nodes, { minLength: 1 }).map((nodes) => {
    // A Lock holds only the uses that are there.
    const lock = Object.fromEntries(
      Object.entries(r.lock).filter(([at]) => nodes.some((n) => n.id === at.split(":")[0])),
    );
    return { a: r, b: { implementation: { ...r.implementation, nodes }, lock } };
  }),
);

const bread = Implementation.parse({
  id: "bread",
  params: { servings: { kind: "scale", default: "4 {serving}" } },
  produces: [{ port: "loaf", product: productId("bread") }],
  nodes: [
    { id: "flour", kind: "input", product: productId("flour"), qty: "500 g" },
    { id: "water", kind: "input", product: productId("water"), qty: "350 g" },
    { id: "mix", kind: "op", technique: techniqueId("mix"), in: ["flour", "water"], text: "Mix." },
  ],
  outputs: { loaf: { from: "mix", storage: [{ condition: "fridge", max: "2 d" }] } },
});
const plain: Recipe = { implementation: bread, lock: {} };
const changed = (edit: (text: string) => string): Recipe => ({
  implementation: Implementation.parse(JSON.parse(edit(JSON.stringify(bread)))),
  lock: {},
});

describe("diff", () => {
  it("is empty between a recipe and itself", () => {
    for (const r of recipes) expect(diff(r, r)).toEqual({ changes: [], order: [], lineage: [] });
  });

  it("applied to the first gives the second, from each fixture to the next and back", () => {
    for (const [i, a] of recipes.entries()) {
      const b = recipes[(i + 1) % recipes.length] ?? a;
      expect(applied(a, b)).toBe(expected(a, b));
      expect(applied(b, a)).toBe(expected(b, a));
    }
  });

  it("applied to the first gives the second, over any two fixtures", () => {
    fc.assert(
      fc.property(anyRecipe, anyRecipe, (a, b) => {
        expect(applied(a, b)).toBe(expected(a, b));
      }),
      RUNS,
    );
  });

  it("applied to the first gives the second, after nodes are dropped and reordered", () => {
    fc.assert(
      fc.property(edited, ({ a, b }) => {
        expect(applied(a, b)).toBe(expected(a, b));
        expect(applied(b, a)).toBe(expected(b, a));
      }),
      RUNS,
    );
  });

  it("is deterministic and leaves both recipes and their Locks unchanged", () => {
    fc.assert(
      fc.property(anyRecipe, anyRecipe, (a, b) => {
        const before = canonicalJson([a, b]);
        const first = canonicalJson(diff(a, b));
        const again = diff(a, b);
        expect(canonicalJson(again)).toBe(first);
        applyDiff(a, again);
        expect(canonicalJson([a, b])).toBe(before);
      }),
      RUNS,
    );
  });

  it("names the field that changed, and ignores the recipe's id", () => {
    const b = changed((s) => s.replace('"350 g"', '"360 g"').replace('"id":"bread"', '"id":"fork"'));
    expect(renderDiff(diff(plain, b))).toBe('~ node water: qty "350 g" → "360 g"');
  });

  it("reports edges, storage entries, and a changed kind by their keys", () => {
    const b = changed((s) =>
      s
        .replace('"in":["flour","water"]', '"in":["water",{"from":"flour","qty":"remainder"}]')
        .replace('"condition":"fridge"', '"condition":"freezer"')
        .replace(
          `"id":"water","kind":"input","product":"${productId("water")}","qty":"350 g"`,
          `"id":"water","kind":"op","technique":"${techniqueId("boil")}","text":"Boil."`,
        ),
    );
    expect(renderDiff(diff(plain, b)).split("\n").sort()).toEqual([
      "+ node water",
      "+ storage output loaf freezer",
      "- node water",
      "- storage output loaf fridge",
      '~ edge mix ← flour: qty (absent) → "remainder"',
      "~ order of mix in",
    ]);
  });

  it("counts a reorder only when entities in both moved", () => {
    const added = changed((s) =>
      s.replace(
        '{"id":"mix"',
        `{"id":"salt","kind":"input","product":"${productId("salt")}","qty":"10 g"},{"id":"mix"`,
      ),
    );
    expect(diff(plain, added).order).toMatchObject([{ list: { list: "nodes" }, reordered: false }]);
    const swapped = changed((s) => s.replace('"in":["flour","water"]', '"in":["water","flour"]'));
    expect(diff(plain, swapped).order).toMatchObject([{ list: { list: "in", node: "mix" }, reordered: true }]);
  });

  it("treats a pin and its Lock entry as one field", () => {
    const implementation = Implementation.parse({
      id: "tart",
      params: {},
      produces: [{ port: "out", product: productId("tart") }],
      nodes: [
        {
          id: "shell",
          kind: "use",
          product: productId("shell"),
          qty: "1",
          measured: "after",
          select: { implementation: "shell" },
        },
      ],
      outputs: {},
    });
    const at = (digit: string): Recipe => ({ implementation, lock: { shell: `sha-256:${digit.repeat(64)}` } });
    expect(diff(at("a"), at("b")).changes).toMatchObject([
      { change: "changed", fields: { select: { from: { lock: at("a").lock["shell"] } } } },
    ]);
    expect(applied(at("a"), at("b"))).toBe(expected(at("a"), at("b")));
  });

  it("ignores an undone split when a different split reuses its node id", () => {
    const reserved: Recipe = {
      implementation: {
        ...bread,
        nodes: [...bread.nodes, { id: "reserve", kind: "input", product: productId("flour"), qty: "5 g" }],
      },
      lock: {},
    };
    const splitWater = { kind: "split", from: ["water"], to: ["water", "reserve"] } as const;
    const restoreWater = { kind: "merge", from: ["water", "reserve"], to: ["water"] } as const;
    const splitFlour = { kind: "split", from: ["flour"], to: ["flour", "reserve"] } as const;
    const restoreFlour = { kind: "merge", from: ["flour", "reserve"], to: ["flour"] } as const;
    const ours = diff(plain, reserved, [splitWater, restoreWater, splitFlour]).lineage;
    const editWater = changed((s) => s.replace('"350 g"', '"360 g"'));
    expect(merge(plain, reserved, editWater, { lineage: { ours } }).conflicts).toEqual([]);
    expect(ours).toEqual([splitFlour]);
    expect(diff(reserved, plain, [restoreFlour, splitWater, restoreWater]).lineage).toEqual([restoreFlour]);
  });

  it("traces additions backward and removals forward through an intermediate node", () => {
    const withReserve: Recipe = {
      implementation: {
        ...bread,
        nodes: [...bread.nodes, { id: "reserve", kind: "input", product: productId("water"), qty: "5 g" }],
      },
      lock: {},
    };
    const split = { kind: "split", from: ["water"], to: ["water", "extra"] } as const;
    const reserve = { kind: "split", from: ["extra"], to: ["extra", "reserve"] } as const;
    const combine = { kind: "merge", from: ["extra", "reserve"], to: ["extra"] } as const;
    const restore = { kind: "merge", from: ["water", "extra"], to: ["water"] } as const;
    expect(diff(plain, withReserve, [split, reserve, restore]).lineage).toEqual([split, reserve]);
    expect(diff(withReserve, plain, [split, combine, restore]).lineage).toEqual([combine, restore]);
    expect(diff(plain, plain, [split, reserve, combine, restore]).lineage).toEqual([]);
  });

  it("keeps only the lineage records that explain a removed or added id", () => {
    const b = changed((s) => s.replaceAll('"water"', '"liquid"'));
    const renamed = { kind: "split", from: ["water"], to: ["liquid"] } as const;
    const unrelated = { kind: "merge", from: ["x", "y"], to: ["x"] } as const;
    expect(diff(plain, b, [renamed, unrelated]).lineage).toEqual([renamed]);
  });
});
