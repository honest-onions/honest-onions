import { schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { compareCodeUnits } from "@honestonions/engines/core";
import { FORMAT, localReferenceId, parseStrictJson, Version, versionId } from "@honestonions/recipe-schema";
import { eq, sql } from "drizzle-orm";
import { link, mkdir, readFile, readdir, rename, rm, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from "vitest";
import { commitVersions } from "../src/commit.ts";
import { createHousehold } from "../src/household.ts";
import { exportLocalMirror } from "../src/mirror-directory.ts";
import { MirrorPreviewTooLarge, previewMirrorExport } from "../src/mirror-preview.ts";
import {
  createMirrorRecord,
  exportHouseholdMirror,
  previewMirrorRecord,
  removeMirrorRecord,
} from "../src/mirror-selection.ts";
import { getRef, getVersion, listRefs } from "../src/objects.ts";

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
  const { db, migrator } = await server.freshDatabase();
  const home = await createHousehold(db, "Home");
  const extra = recipe("other", "3 g");
  const refs = [drink, old, draft, { name: "other", target: versionId(extra) }, { ...water, target: old.target }];
  const result = await commitVersions(db, home, {
    versions: [previous, child, parent, extra].map((body) => ({ body })),
    moves: [...refs.map((ref) => ({ ...ref, expected: null })), { ...water, expected: old.target }],
  });
  expect(result.ok).toBe(true);
  return { db, home, migrator };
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
  const unchanged = await result.preview(db, home, result.files);
  expect(unchanged).toEqual(previewMirrorExport(result.files, snapshot));
  expect(unchanged).toMatchObject([
    { name: drink.name, status: "unchanged", proposedId: drink.target },
    { name: water.name, status: "unchanged", proposedId: water.target },
  ]);
  const edit = result.files[1]!;
  const contents = edit.contents.replace('"2 g"', '"4 g"');
  const edits = [{ ...edit, contents }];
  const pending = result.preview(db, home, edits);
  edits[0]!.contents = edit.contents;
  const changes = await pending;
  expect(changes).toEqual(previewMirrorExport([{ ...edit, contents }], snapshot));
  const proposedId = versionId(recipe("water", "4 g", [water.target]));
  expect(changes).toMatchObject([{ name: water.name, status: "proposed", baseId: water.target, proposedId }]);
  expect(await getVersion(db, home, proposedId)).toBeUndefined();
  expect(await listRefs(db, home)).toEqual(before);
});

test("review follows both merge parents and their old Locks without exporting the former child", async () => {
  const { db, home } = await setup();
  const left = recipe("drink", "3 g", [drink.target]);
  const right = recipe("drink", "4 g", [drink.target]);
  const merged = recipe("drink", "5 g", [versionId(left), versionId(right)]);
  const ref = { name: drink.name, target: versionId(merged) };
  const moved = await commitVersions(db, home, {
    versions: [left, right, merged].map((body) => ({ body })),
    moves: [{ ...ref, expected: drink.target }],
  });
  expect(moved.ok).toBe(true);

  const result = await exportHouseholdMirror(db, home, [ref]);
  expect(result.files.map(({ contents }) => parseStrictJson(contents))).toEqual([{ ...merged, versionId: ref.target }]);
  expect(await result.preview(db, home, result.files)).toMatchObject([
    { name: ref.name, status: "unchanged", proposedId: ref.target },
  ]);
  const swapped = { ...merged, versionId: ref.target, parents: merged.parents.toReversed() };
  await expect(result.preview(db, home, [{ ...result.files[0]!, contents: JSON.stringify(swapped) }])).rejects.toThrow(
    /parent claims changed/,
  );
  expect(await getRef(db, home, ref.name)).toEqual({ ...ref, seq: 2 });
});

test("a competing local edit leaves the current ref untouched and the conflict available for review", async () => {
  const { db, home } = await setup();
  const result = await exportHouseholdMirror(db, home, [water]);
  const { refs, files } = result;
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
  expect(await result.preview(db, home, edits)).toEqual(preview);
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

test("keeps the original ref and counter even when the caller edits its selection and the head returns", async () => {
  const { db, home } = await setup();
  const selected = { ...water };
  const exporting = exportHouseholdMirror(db, home, [selected]);
  selected.name = old.name;
  const result = await exporting;
  expect(result.refs).toEqual([{ ...water, seq: 2 }]);
  expect(Reflect.set(result.refs[0]!, "seq", 4)).toBe(false);
  expect(Reflect.set(result.refs, 0, old)).toBe(false);
  expect(Reflect.set(result, "refs", [old])).toBe(false);

  const moved = await commitVersions(db, home, {
    moves: [
      { name: water.name, expected: water.target, target: old.target },
      { ...water, expected: old.target },
    ],
  });
  expect(moved.ok).toBe(true);
  const edits = result.files.map(({ path, contents }) => ({ path, contents: contents.replace('"2 g"', '"4 g"') }));
  expect(await result.preview(db, home, edits)).toMatchObject([
    { name: water.name, status: "stale", currentId: water.target, conflicts: [] },
  ]);
  expect(await getRef(db, home, water.name)).toEqual({ ...water, seq: 4 });
});

test("an export belongs to its household even if another has identical refs and Versions", async () => {
  const { db, home } = await setup();
  const other = await createHousehold(db, "Other");
  const copy = await commitVersions(db, other, {
    versions: [{ body: previous }, { body: child }],
    moves: [
      { ...water, expected: null, target: old.target },
      { ...water, expected: old.target },
    ],
  });
  expect(copy.ok).toBe(true);
  const result = await exportHouseholdMirror(db, home, [water]);
  expect(await getRef(db, other, water.name)).toEqual(result.refs[0]);
  await expect(result.preview(db, other, result.files)).rejects.toThrow("household");
});

test("incoming paths and Locks cannot add unrelated household Versions to the selection", async () => {
  const { db, home } = await setup();
  const secret = recipe("water", "10 g");
  const privateRef = { name: "private", target: versionId(secret) };
  const stored = await commitVersions(db, home, {
    versions: [{ body: secret }],
    moves: [{ ...privateRef, expected: null }],
  });
  expect(stored.ok).toBe(true);
  const before = await listRefs(db, home);
  const result = await exportHouseholdMirror(db, home, [drink, water]);
  const parentFile = result.files[0]!;
  const changed = { ...parentFile, contents: parentFile.contents.replace(water.target, privateRef.target) };
  await expect(result.preview(db, home, [changed])).rejects.toThrow(/locked to unknown Version/);
  const outside = { ...parentFile, path: "recipes/recipe-other.json" };
  await expect(result.preview(db, home, [...result.files, outside])).rejects.toThrow(/Unknown mirror path/);
  expect(await listRefs(db, home)).toEqual(before);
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

async function localMirror({ db, home }: Pick<Awaited<ReturnType<typeof setup>>, "db" | "home">, selection = [water]) {
  const result = await exportLocalMirror(db, home, selection);
  onTestFinished(() => rm(result.directory, { recursive: true, force: true }));
  return result;
}

const waterPath = "recipes/recipe-water.json";

test("each local export verifies the exact private tree and leaves earlier edits alone", async () => {
  const { db, home } = await setup();
  const before = await listRefs(db, home);
  const expected = await exportHouseholdMirror(db, home, [water, drink]);
  const first = await localMirror({ db, home }, [drink, water]);
  const { directory } = first;
  expect(await readdir(directory)).toEqual(["recipes"]);
  const names = await readdir(join(directory, "recipes"));
  expect(names.sort(compareCodeUnits)).toEqual(["recipe-drink.json", "recipe-water.json"]);
  for (const folder of [directory, join(directory, "recipes")]) {
    expect((await stat(folder)).mode & 0o777).toBe(0o700);
  }
  for (const { path, contents } of expected.files) {
    const file = join(directory, path);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file)).toEqual(Buffer.from(contents));
  }
  await first.verify(home);
  const unchanged = await expected.preview(db, home, expected.files);
  expect(await first.preview(db, home)).toEqual(unchanged);

  // A whitespace-only edit changes the bytes even though the Version is unchanged.
  const path = join(directory, waterPath);
  const edited = (await readFile(path, "utf8")).trimEnd();
  await writeFile(path, edited);
  await expect(first.verify(home)).rejects.toThrow("differ");
  expect(await first.preview(db, home)).toEqual(unchanged);
  const next = await localMirror({ db, home }, [water, drink]);
  expect(next.directory).not.toBe(directory);
  await next.verify(home);
  expect(await readFile(path, "utf8")).toBe(edited);
  expect(await listRefs(db, home)).toEqual(before);
});

test("an edited file previews against the retained selection before and after a conflicting head move", async () => {
  const { db, home } = await setup();
  const before = await listRefs(db, home);
  const result = await localMirror({ db, home });
  const file = join(result.directory, waterPath);
  const edit = (await readFile(file, "utf8")).replace('"2 g"', '"4 g"');
  await writeFile(file, edit);
  const proposedId = versionId(recipe("water", "4 g", [water.target]));
  expect(await result.preview(db, home)).toMatchObject([
    { name: water.name, status: "proposed", baseId: water.target, proposedId },
  ]);
  expect(await listRefs(db, home)).toEqual(before);
  expect(await getVersion(db, home, proposedId)).toBeUndefined();

  const body = recipe("water", "3 g", [water.target]);
  const target = versionId(body);
  const moved = await commitVersions(db, home, {
    versions: [{ body }],
    moves: [{ name: water.name, target, expected: water.target }],
  });
  expect(moved.ok).toBe(true);
  const current = await listRefs(db, home);
  expect(await result.preview(db, home)).toMatchObject([
    {
      status: "stale",
      baseId: water.target,
      currentId: target,
      proposedId,
      conflicts: [{ class: "edit-edit", field: "qty", base: "2 g", ours: "3 g", theirs: "4 g" }],
    },
  ]);
  expect(await listRefs(db, home)).toEqual(current);
  expect(await getVersion(db, home, proposedId)).toBeUndefined();
  expect(await readFile(file, "utf8")).toBe(edit);
});

test("directory review checks the household before reading files and preserves invalid edits", async () => {
  const { db, home } = await setup();
  const before = await listRefs(db, home);
  const other = await createHousehold(db, "Other");
  const result = await localMirror({ db, home });
  const file = join(result.directory, waterPath);
  const original = await readFile(file, "utf8");
  const tampered = original.replace(water.target, old.target);
  await writeFile(file, tampered);
  await expect(result.preview(db, home)).rejects.toThrow("Version id");
  expect(await readFile(file, "utf8")).toBe(tampered);
  const invalid = Buffer.from(original);
  invalid[invalid.indexOf("water")] = 0xff;
  await writeFile(file, invalid);
  await expect(result.preview(db, other)).rejects.toThrow("household");
  await expect(result.verify(other)).rejects.toThrow("household");
  await expect(result.preview(db, home)).rejects.toThrow(/utf-8/i);
  expect(await readFile(file)).toEqual(invalid);
  expect(await listRefs(db, home)).toEqual(before);
});

test("directory review rejects unselected, missing or linked files without following them", async () => {
  const { db, home } = await setup();
  const result = await localMirror({ db, home });
  const other = await localMirror({ db, home });
  const recipe = join(result.directory, waterPath);
  const source = join(other.directory, waterPath);
  const reject = async (reason: string) => {
    await expect(result.verify(home)).rejects.toThrow(reason);
    await expect(result.preview(db, home)).rejects.toThrow(reason);
  };
  for (const [extra, reason] of [
    [".hidden", "Unexpected mirror directory"],
    ["recipes/recipe-other.json", "unexpected mirror file"],
  ] as const) {
    const path = join(result.directory, extra);
    await writeFile(path, "unexpected", { flag: "wx" });
    await reject(reason);
    await unlink(path);
  }
  const wrongCase = join(result.directory, "recipes/Recipe-water.json");
  await rename(recipe, wrongCase);
  await reject("unexpected mirror file");
  await unlink(wrongCase);
  await reject("Missing");
  await mkdir(recipe);
  await reject("unexpected mirror file");
  await rmdir(recipe);
  await symlink(source, recipe);
  await reject("unexpected mirror file");
  await unlink(recipe);
  await link(source, recipe);
  await reject("without links");
  await unlink(recipe);
  const recipes = join(result.directory, "recipes");
  await rmdir(recipes);
  await symlink(join(other.directory, "recipes"), recipes);
  await reject("Unexpected mirror directory");
  await unlink(recipes);
  await rmdir(result.directory);
  await symlink(other.directory, result.directory);
  await reject("private mirror directory");
});

test("a replacement recipe directory is rejected even if all the bytes match", async () => {
  const { db, home } = await setup();
  const result = await localMirror({ db, home });
  const other = await localMirror({ db, home });
  const recipes = join(result.directory, "recipes");
  await rename(recipes, join(other.directory, "original"));
  await rename(join(other.directory, "recipes"), recipes);
  await expect(result.verify(home)).rejects.toThrow("replaced");
  await expect(result.preview(db, home)).rejects.toThrow("replaced");
});

async function members() {
  const { db, home, migrator } = await setup();
  const other = await createHousehold(db, "Other");
  const cook = { userId: "cook", householdId: home };
  const owner = { userId: "owner", householdId: home };
  const neighbor = { userId: "neighbor", householdId: other };
  const accounts = [cook, owner, neighbor];
  await db
    .insert(schema.user)
    .values(accounts.map(({ userId }) => ({ id: userId, name: userId, email: userId + "@example.com" })));
  await db
    .insert(schema.member)
    .values(
      accounts.map((account) => ({ ...account, role: account === owner ? ("owner" as const) : ("cook" as const) })),
    );
  const records = (namespaceId = home) =>
    withNamespace(db, namespaceId, (tx) => tx.select().from(schema.mirrorExports));
  return { db, home, other, cook, owner, neighbor, records, migrator };
}

test("only an explicit, successful household export retains the exact selected heads, without recipe bodies", async () => {
  const { db, home, cook, records } = await members();
  const before = await listRefs(db, home);
  const local = await exportHouseholdMirror(db, home, [drink, water]);
  for (const selection of [[], [draft, water], [drink], [water, old], [water, water], [{ ...water, seq: 1 }]]) {
    await expect(createMirrorRecord(db, cook, selection)).rejects.toThrow();
  }
  expect(await records()).toEqual([]);

  const input = { ...water };
  const saving = createMirrorRecord(db, cook, [drink, input]);
  input.name = old.name;
  const { id, files } = (await saving)!;
  expect(files).toEqual(local.files);
  expect(await records()).toStrictEqual([
    {
      namespaceId: home,
      id,
      refs: [
        { ...water, seq: 2 },
        { ...drink, seq: 1 },
      ],
    },
  ]);
  const second = (await createMirrorRecord(db, cook, [water, drink]))!;
  expect(second.id).not.toBe(id);
  expect(second.files).toEqual(files);
  expect(await removeMirrorRecord(db, cook, id)).toBe(true);
  expect(await removeMirrorRecord(db, cook, id)).toBe(false);
  expect(await previewMirrorRecord(db, cook, id, files)).toBeUndefined();
  expect(await records()).toStrictEqual([{ namespaceId: home, id: second.id, refs: local.refs }]);
  expect(await listRefs(db, home)).toEqual(before);
});

test("a bounded preview follows each selected Version, parent and Lock once or refuses the whole review", async () => {
  const { db, cook } = await members();
  const { id, files } = (await createMirrorRecord(db, cook, [drink, water]))!;
  const limits = {
    maxHistoryVersions: 3,
    maxEntries: 100,
    maxListLength: 64,
    maxOwnerLength: 256,
    maxCompetingLines: 100,
  };
  const subset = [files[0]!];
  // Drink and water are selected, water is also locked, and water has one earlier parent.
  await expect(previewMirrorRecord(db, cook, id, subset, { ...limits, maxHistoryVersions: 2 })).rejects.toThrow(
    MirrorPreviewTooLarge,
  );
  expect(await previewMirrorRecord(db, cook, id, subset, limits)).toEqual(
    await previewMirrorRecord(db, cook, id, subset),
  );
});

test("a fresh server module previews a subset from the record and keeps the original counter through ABA and conflict", async () => {
  const { db, home, cook, owner } = await members();
  const { id, files } = structuredClone((await createMirrorRecord(db, cook, [drink, water]))!);
  vi.resetModules();
  const { previewMirrorRecord: preview } = await import("../src/mirror-selection.ts");
  expect(await preview(db, owner, id, files)).toMatchObject([{ status: "unchanged" }, { status: "unchanged" }]);
  const file = files[1]!;
  const changed = { ...file, contents: file.contents.replace('"2 g"', '"4 g"') };
  const proposedId = versionId(recipe("water", "4 g", [water.target]));
  const incoming = { ...changed };
  const first = preview(db, owner, id, [incoming]);
  incoming.contents = file.contents;
  expect(await first).toMatchObject([{ name: water.name, status: "proposed", proposedId }]);

  const moved = await commitVersions(db, home, {
    moves: [
      { name: water.name, expected: water.target, target: old.target },
      { ...water, expected: old.target },
    ],
  });
  expect(moved.ok).toBe(true);
  expect(await preview(db, owner, id, [changed])).toMatchObject([
    { name: water.name, status: "stale", baseId: water.target, currentId: water.target, proposedId, conflicts: [] },
  ]);
  const body = recipe("water", "3 g", [water.target]);
  const target = versionId(body);
  const local = await commitVersions(db, home, {
    versions: [{ body }],
    moves: [{ name: water.name, target, expected: water.target }],
  });
  expect(local.ok).toBe(true);
  const before = await listRefs(db, home);
  expect(await preview(db, owner, id, [changed])).toMatchObject([
    {
      status: "stale",
      baseId: water.target,
      currentId: target,
      proposedId,
      conflicts: [{ class: "edit-edit", field: "qty", base: "2 g", ours: "3 g", theirs: "4 g" }],
    },
  ]);
  expect(await listRefs(db, home)).toEqual(before);
  expect(await getVersion(db, home, proposedId)).toBeUndefined();
});

test("returned paths, hashes and Locks cannot enlarge or replace the saved selection", async () => {
  const { db, home, cook, records } = await members();
  const secret = recipe("water", "10 g");
  const target = versionId(secret);
  const stored = await commitVersions(db, home, {
    versions: [{ body: secret }],
    moves: [{ name: "private", target, expected: null }],
  });
  expect(stored.ok).toBe(true);
  const { id, files } = (await createMirrorRecord(db, cook, [water, drink]))!;
  const before = await records();
  const file = files[0]!;
  const outside = { ...file, path: "recipes/recipe-other.json" };
  const swapped = { ...file, contents: file.contents.replace(drink.target, target) };
  const lock = { ...file, contents: file.contents.replace(water.target, target) };
  await expect(previewMirrorRecord(db, cook, id, [outside])).rejects.toThrow("Unknown mirror path");
  await expect(previewMirrorRecord(db, cook, id, [swapped])).rejects.toThrow("Version id");
  await expect(previewMirrorRecord(db, cook, id, [lock])).rejects.toThrow("locked to unknown Version");
  expect(await records()).toEqual(before);
});

test("knowing the record id gives neither departed members nor another household access, even with identical heads", async () => {
  const { db, home, other, cook, owner, neighbor, records } = await members();
  const copy = await commitVersions(db, other, {
    versions: [{ body: previous }, { body: child }],
    moves: [
      { ...water, expected: null, target: old.target },
      { ...water, expected: old.target },
    ],
  });
  expect(copy.ok).toBe(true);
  const { id, files } = (await createMirrorRecord(db, cook, [water]))!;
  await db.delete(schema.member).where(eq(schema.member.userId, cook.userId));
  for (const actor of [cook, { userId: neighbor.userId, householdId: home }]) {
    expect(await createMirrorRecord(db, actor, [water])).toBeUndefined();
    expect(await previewMirrorRecord(db, actor, id, files)).toBeUndefined();
    expect(await removeMirrorRecord(db, actor, id)).toBe(false);
  }
  expect(await previewMirrorRecord(db, neighbor, id, files)).toBeUndefined();
  expect(await removeMirrorRecord(db, neighbor, id)).toBe(false);
  expect(await previewMirrorRecord(db, owner, "invalid", files)).toBeUndefined();
  expect(await removeMirrorRecord(db, owner, "invalid")).toBe(false);
  expect(await records(other)).toEqual([]);
  expect(await records()).toHaveLength(1);
  expect(await previewMirrorRecord(db, owner, id, files)).toMatchObject([{ status: "unchanged" }]);
  expect(await removeMirrorRecord(db, owner, id)).toBe(true);
});

test("forced tenant isolation and column grants protect saved selections and prevent record id reuse", async () => {
  const { db, home, other, cook, migrator, records } = await members();
  const { id } = (await createMirrorRecord(db, cook, [water]))!;
  expect(await db.select().from(schema.mirrorExports)).toEqual([]);
  expect((await migrator.query("select * from mirror_exports")).rows).toEqual([]);
  const refs = JSON.stringify([{ ...water, seq: 4 }]);
  const denied = { cause: { code: "42501" } };
  await expect(
    withNamespace(db, other, (tx) =>
      tx.execute(sql`insert into mirror_exports(namespace_id, refs) values (${home}, ${refs})`),
    ),
  ).rejects.toMatchObject(denied);
  await expect(
    withNamespace(db, home, (tx) => tx.execute(sql`update mirror_exports set refs = ${refs}`)),
  ).rejects.toMatchObject(denied);
  expect(await removeMirrorRecord(db, cook, id)).toBe(true);
  await expect(
    withNamespace(db, home, (tx) =>
      tx.execute(sql`insert into mirror_exports(namespace_id, id, refs) values (${home}, ${id}, ${refs})`),
    ),
  ).rejects.toMatchObject(denied);
  expect(await records()).toEqual([]);
});

test("nested review and removal restore the calling household, even when membership fails", async () => {
  const { db, home, other, cook, neighbor } = await members();
  await withNamespace(db, other, async (tx) => {
    const visible = () => tx.select({ id: schema.household.namespaceId }).from(schema.household);
    const { id, files } = (await createMirrorRecord(tx, cook, [water]))!;
    expect(await visible()).toEqual([{ id: other }]);
    expect(await tx.select().from(schema.mirrorExports)).toEqual([]);
    const former = { userId: neighbor.userId, householdId: home };
    expect(await previewMirrorRecord(tx, former, id, files)).toBeUndefined();
    expect(await visible()).toEqual([{ id: other }]);
    expect(await previewMirrorRecord(tx, cook, id, files)).toMatchObject([{ status: "unchanged" }]);
    expect(await visible()).toEqual([{ id: other }]);
    expect(await removeMirrorRecord(tx, cook, id)).toBe(true);
    expect(await visible()).toEqual([{ id: other }]);
  });
});
