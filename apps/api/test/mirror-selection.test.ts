import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { FORMAT, localReferenceId, parseStrictJson, Version, versionId } from "@honestonions/recipe-schema";
import { afterAll, beforeAll, expect, test } from "vitest";
import { commitVersions } from "../src/commit.ts";
import { createHousehold } from "../src/household.ts";
import { previewMirrorExport } from "../src/mirror-preview.ts";
import { exportHouseholdMirror } from "../src/mirror-selection.ts";
import { getRef, listRefs } from "../src/objects.ts";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(async () => {
  await server.stop();
});

const product = localReferenceId("p", "water");
function recipe(id: string, qty: string, parents: string[] = []): Version {
  return Version.parse({
    format: FORMAT,
    implementation: {
      id,
      params: {},
      produces: [{ port: "out", product }],
      nodes: [{ id: "water", kind: "input", product, qty }],
      outputs: { out: { from: "water" } },
    },
    parents,
    lock: {},
  });
}

const previous = recipe("water", "1 g");
const child = recipe("water", "2 g", [versionId(previous)]);
const parent = recipe("drink", "2 g");
parent.implementation.nodes = [
  { id: "water", kind: "use", product, qty: "2 g", measured: "before", select: { implementation: "water" } },
];
parent.lock = { water: versionId(child) };

const drink = { name: "main", target: versionId(parent) };
const water = { name: "base/water", target: versionId(child) };
const old = { name: "earlier", target: versionId(previous) };
const draft = { name: "draft/main", target: versionId(parent) };

async function setup() {
  const { db } = await server.freshDatabase();
  const home = await createHousehold(db, "Home");
  const extra = recipe("other", "3 g");
  const refs = [drink, old, draft, { name: "other", target: versionId(extra) }, { ...water, target: old.target }];
  const result = await commitVersions(db, home, {
    versions: [previous, child, parent, extra].map((body) => ({ body })),
    moves: [...refs.map((ref) => ({ ...ref, expected: null })), { ...water, expected: old.target }],
  });
  expect(result.ok).toBe(true);
  return { db, home };
}

test("selected library heads round trip locally with their ref counters and only parent hashes in the files", async () => {
  const { db, home } = await setup();
  const before = await listRefs(db, home);
  const result = await exportHouseholdMirror(db, home, [drink, water]);
  expect(await exportHouseholdMirror(db, home, [water, drink])).toEqual(result);
  expect(result.refs).toEqual([
    { ...water, seq: 2 },
    { ...drink, seq: 1 },
  ]);
  expect(result.files.map(({ path }) => path)).toEqual(["recipes/recipe-drink.json", "recipes/recipe-water.json"]);
  expect(result.files.map(({ contents }) => parseStrictJson(contents))).toEqual([
    { ...parent, versionId: drink.target },
    { ...child, versionId: water.target },
  ]);

  const snapshot = {
    refs: result.refs.map((exported) => ({ exported, current: exported })),
    objects: [previous, child, parent].map((version) => ({ id: versionId(version), version })),
  };
  expect(previewMirrorExport(result.files, snapshot)).toMatchObject([
    { name: drink.name, status: "unchanged", proposedId: drink.target },
    { name: water.name, status: "unchanged", proposedId: water.target },
  ]);
  const edit = result.files[1]!;
  const contents = edit.contents.replace('"2 g"', '"4 g"');
  expect(previewMirrorExport([{ ...edit, contents }], snapshot)).toMatchObject([
    { name: water.name, status: "proposed", baseId: water.target },
  ]);
  expect(await listRefs(db, home)).toEqual(before);
});

test("a competing local edit leaves the current ref untouched and the conflict available for review", async () => {
  const { db, home } = await setup();
  const { refs, files } = await exportHouseholdMirror(db, home, [water]);
  const local = recipe("water", "3 g", [water.target]);
  const target = versionId(local);
  const moved = await commitVersions(db, home, {
    versions: [{ body: local }],
    moves: [{ name: water.name, expected: water.target, target }],
  });
  expect(moved.ok).toBe(true);
  const current = await getRef(db, home, water.name);
  expect(current).toEqual({ name: water.name, target, seq: 3 });

  const edits = files.map(({ path, contents }) => ({ path, contents: contents.replace('"2 g"', '"4 g"') }));
  const preview = previewMirrorExport(edits, {
    refs: [{ exported: refs[0]!, current: current! }],
    objects: [previous, child, local].map((version) => ({ id: versionId(version), version })),
  });
  expect(preview).toMatchObject([
    {
      status: "stale",
      baseId: water.target,
      currentId: target,
      conflicts: [{ class: "edit-edit", field: "qty", base: "2 g", ours: "3 g", theirs: "4 g" }],
    },
  ]);
  expect(await getRef(db, home, water.name)).toEqual(current);
});

test("selection never follows a Lock automatically or substitutes a different Version", async () => {
  const { db, home } = await setup();
  for (const selection of [[drink], [drink, old]]) {
    await expect(exportHouseholdMirror(db, home, selection)).rejects.toThrow("Unselected or invalid dependency");
  }
});

test("a missing, stale or foreign ref refuses the whole selection without revealing another head", async () => {
  const { db, home } = await setup();
  const other = await createHousehold(db, "Other");
  const foreign = { ...water, name: "foreign" };
  const result = await commitVersions(db, other, {
    versions: [{ body: previous }, { body: child }],
    moves: [{ ...foreign, expected: null }],
  });
  expect(result.ok).toBe(true);
  for (const ref of [
    foreign,
    { ...water, name: "missing" },
    { ...water, target: old.target },
    { ...water, seq: 1 },
    { ...water, seq: 2_147_483_648 },
  ]) {
    await expect(exportHouseholdMirror(db, home, [drink, ref])).rejects.toThrow(/^Missing or stale mirror selection$/);
  }
  expect(await listRefs(db, home, [])).toEqual([]);
});

test("requires an explicit non-draft selection with one ref per Implementation", async () => {
  const { db, home } = await setup();
  await expect(exportHouseholdMirror(db, home, [])).rejects.toThrow();
  await expect(exportHouseholdMirror(db, home, [{ ...water, target: "" }])).rejects.toThrow();
  await expect(exportHouseholdMirror(db, home, [draft, water])).rejects.toThrow("draft");
  await expect(exportHouseholdMirror(db, home, [water, water])).rejects.toThrow("Duplicate mirror ref");
  await expect(exportHouseholdMirror(db, home, [water, old])).rejects.toThrow("Duplicate mirror Implementation");
});
