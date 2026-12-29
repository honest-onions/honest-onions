import { compareCodeUnits } from "@honestonions/engines/core";
import {
  localReferenceId,
  canonicalVersion,
  FORMAT,
  parseStrictJson,
  Version,
  versionId,
} from "@honestonions/recipe-schema";
import { expect, test } from "vitest";
import { exportMirror } from "../src/mirror.ts";

function recipe(id: string, name = "Test stew"): Version {
  return Version.parse({
    format: FORMAT,
    implementation: {
      id,
      name,
      params: {},
      produces: [{ port: "out", product: localReferenceId("p", "stew") }],
      nodes: [{ id: "pot", kind: "op", technique: localReferenceId("t", "mix"), text: "Mix." }],
      outputs: { out: { from: "pot" } },
    },
    parents: [],
    lock: {},
  });
}

const select = (...versions: Version[]) => new Map(versions.map((v) => [v.implementation.id, versionId(v)]));
const objects = (...versions: Version[]) => new Map(versions.map((v) => [versionId(v), v]));

test("similar names have stable, distinct paths and identical bytes across selection and record orders", () => {
  const a = recipe("stew-a", "Test stew");
  const b = recipe("stew_b", "Test-stew");
  a.implementation.tags = ["z", "a"];
  a.implementation.outputs.out = { from: "pot", yield: { z: "last", a: "first" } };
  const selected = select(b, a);
  const store = objects(a, b);
  const files = exportMirror(selected, store);
  expect(files.map((file) => file.path)).toEqual(["recipes/recipe-stew-a.json", "recipes/recipe-stew_b.json"]);
  expect(exportMirror(selected, store)).toEqual(files);
  expect(a.implementation.tags).toEqual(["z", "a"]);
  const equivalent = canonicalVersion(a);
  equivalent.implementation.outputs.out = { from: "pot", yield: { a: "first", z: "last" } };
  expect(exportMirror(select(equivalent, b), objects(b, equivalent))).toEqual(files);
  const text = files[0]!.contents;
  const document = parseStrictJson(text);
  expect(document).toEqual({ ...equivalent, versionId: versionId(a) });
  expect(text).toBe(JSON.stringify(document, null, 2) + "\n");
});

test("a merge keeps the first parent first and exports neither parent body nor unrelated household objects", () => {
  const left = recipe("stew", "Earlier left");
  const right = recipe("stew", "Earlier right");
  const merge = recipe("stew");
  const parents = [versionId(left), versionId(right)].sort(compareCodeUnits).reverse();
  merge.parents = [...parents];
  const store = new Map<string, unknown>(objects(left, right, merge, recipe("other")));
  store.set("pantry", { items: ["excluded household item"] });
  const files = exportMirror(select(merge), store);
  expect(files).toHaveLength(1);
  expect(parseStrictJson(files[0]!.contents)).toEqual({ ...merge, parents, versionId: versionId(merge) });
  expect(exportMirror(select(merge), objects(merge))).toEqual(files);
  expect(exportMirror(new Map(), store)).toEqual([]);
});

test.each(["../escape", "a/b", "a\\b", "C:drive", "x".repeat(256)])("rejects invalid mirror path %s", (id) => {
  const v = recipe("stew");
  expect(() => exportMirror(new Map([[id, versionId(v)]]), objects(v))).toThrow("Invalid mirror path");
});

test("a missing selection identifies the missing Version, and a mismatched or non-recipe body fails closed", () => {
  const a = recipe("a");
  const b = recipe("b");
  const id = versionId(b);
  const store = new Map<string, unknown>(objects(a));
  expect(() => exportMirror(select(a, b), store)).toThrow(`Missing selected Version ${id} for b`);
  store.set(id, { pantry: ["excluded"] });
  expect(() => exportMirror(select(b), store)).toThrow("Invalid selected Version");
  store.set(id, recipe("b", "Changed"));
  expect(() => exportMirror(select(b), store)).toThrow("does not match");
  expect(() => exportMirror(new Map([["a", id]]), objects(b))).toThrow("does not match");
});

test("a private pin cannot disclose even its identifier unless its exact Version is selected", () => {
  const child = recipe("secret", "Private stew");
  const parent = recipe("dinner");
  parent.implementation.nodes = [
    {
      kind: "use",
      id: "pot",
      product: localReferenceId("p", "stew"),
      measured: "before",
      qty: "1 g",
      select: { implementation: "secret" },
    },
  ];
  parent.lock = { pot: versionId(child) };
  const newer = recipe("secret", "Later");
  const store = objects(parent, child, newer);
  expect(() => exportMirror(select(parent), store)).toThrow(
    /^Unselected or invalid dependency in recipes\/recipe-dinner\.json$/,
  );
  expect(() => exportMirror(select(parent, newer), store)).toThrow("Unselected or invalid dependency");
  const files = exportMirror(select(parent, child), store);
  expect(files).toHaveLength(2);
  expect(parseStrictJson(files[0]!.contents)).toEqual({ ...parent, versionId: versionId(parent) });
});

test("inline lineage cannot reveal an unselected child after its pin is gone", () => {
  const v = recipe("stew");
  v.parents = [versionId(recipe("stew", "Before"))];
  v.lineage = [{ kind: "inline", from: ["old"], to: ["pot"], child: "secret" }];
  expect(() => exportMirror(select(v), objects(v))).toThrow("Unselected or invalid dependency");
});
