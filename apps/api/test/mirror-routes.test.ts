import { schema } from "@honestonions/db";
import { compareCodeUnits } from "@honestonions/engines/core";
import { syncScopeSchema } from "@honestonions/household-sync/grocery";
import { parseStrictJson, versionId } from "@honestonions/recipe-schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
// Exercise the load order used by consumers that read recipe objects before starting the API.
import { getVersion, listRefs } from "../src/objects.ts";
import { MAX_BODY_BYTES } from "../src/app.ts";
import { fullDocument } from "../src/document.ts";
import { commitVersions } from "../src/commit.ts";
import { createMirrorRecord } from "../src/mirror-selection.ts";
import type { MirrorFile } from "../src/mirror.ts";
import { ProblemSchema } from "../src/problems.ts";
import { soupHistory, startTestServer, syncHouseholds, type TestServer, version } from "./sync-fixture.ts";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(async () => {
  await server.stop();
});

const { child, one, two } = soupHistory();
const soup = { name: "soup", target: two.id, seq: 2 };
const stock = { name: "stock", target: child.id, seq: 1 };
const refs = [soup, stock];

async function setup() {
  const database = await server.freshDatabase();
  const { db } = database;
  const { app, openApp, mine, theirs, signUp } = await syncHouseholds(database);
  const verified = await app.request("/api/v1/sync/scope", { headers: { Cookie: mine.session } });
  const scope = syncScopeSchema().parse(await verified.json());
  expect(scope).toEqual(mine.scope);
  const saved = await commitVersions(db, scope.household, {
    versions: [child, one, two],
    moves: [
      { name: soup.name, expected: null, target: one.id },
      { ...soup, expected: one.id },
      { ...stock, expected: null },
      { ...stock, name: "draft/stock", expected: null },
      { ...stock, name: "other", expected: null },
    ],
  });
  expect(saved.ok).toBe(true);

  let current = app;
  const restart = () => {
    current = openApp();
  };
  async function post(action: string, body: unknown, cookie = mine.session, type = "application/json") {
    const res = await current.request("/api/v1/mirror/" + action, {
      method: "POST",
      headers: { "Content-Type": type, cookie },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    expect(res.headers.get("cache-control")).toContain("no-store");
    return res;
  }
  async function create() {
    const res = await post("exports", { scope, refs: [stock, soup] });
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string; files: MirrorFile[] };
  }
  return { db, database, app, mine, theirs, scope, signUp, restart, post, create };
}

async function refused(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toBe("application/problem+json");
  const value: unknown = await response.json();
  const problem = ProblemSchema.strict().parse(value);
  expect(problem.status).toBe(status);
  expect(problem.detail).toBeUndefined();
  expect(JSON.stringify(value)).not.toMatch(/private-input|sha-256:|\.json|stock|soup|Error|stack/);
}

test("the API describes required mirror counters when recipe objects load first", () => {
  const doc = fullDocument();
  expect(doc.components?.schemas?.["MirrorHead"]).toMatchObject({ required: ["name", "target", "seq"] });
});

test("a new app finds the original export and previews a subset, including competing edits, without writing", async () => {
  const { db, scope, signUp, restart, post, create } = await setup();
  const before = await listRefs(db, scope.household);
  const { id, files } = await create();
  expect(files.map((file) => file.path)).toEqual(["recipes/recipe-stock.json", "recipes/recipe-t.json"]);
  expect(files.map((file) => parseStrictJson(file.contents))).toEqual([
    { ...child.body, versionId: child.id },
    { ...two.body, versionId: two.id },
  ]);
  for (const { contents } of files) expect(contents).toBe(JSON.stringify(parseStrictJson(contents), null, 2) + "\n");
  expect(await listRefs(db, scope.household)).toEqual(before);
  const member = await signUp("cook", scope.household);
  restart();
  const records = await post("records", { scope: member.scope }, member.session);
  expect(await records.json()).toEqual({ records: [{ id, refs }], next: null });
  const unchanged = await post("preview", { scope: member.scope, id, files }, member.session);
  expect(await unchanged.json()).toMatchObject({
    reviews: [
      { name: stock.name, status: "unchanged" },
      { name: soup.name, status: "unchanged" },
    ],
  });

  const file = files[0]!;
  const edit = { ...file, contents: file.contents.replace('"1 g"', '"4 g"') };
  const preview = () => post("preview", { scope, id, files: [edit] });
  const proposed = await preview();
  expect(proposed.status).toBe(200);
  const implementation = child.body.implementation;
  const withQty = (qty: string) => ({ ...implementation, nodes: [{ ...implementation.nodes[0]!, qty }] });
  const proposedId = versionId({
    format: child.body.format,
    implementation: withQty("4 g"),
    parents: [child.id],
    lock: {},
  });
  expect(await proposed.json()).toMatchObject({
    reviews: [
      {
        name: stock.name,
        status: "proposed",
        baseId: child.id,
        currentId: child.id,
        proposedId,
        diff: { changes: [{ change: "changed", fields: { qty: { from: "1 g", to: "4 g" } } }] },
        conflicts: [],
      },
    ],
  });
  expect(await listRefs(db, scope.household)).toEqual(before);

  const local = version("local", [child.id], {}, withQty("3 g"));
  const advanced = await commitVersions(db, scope.household, {
    versions: [local],
    moves: [{ name: stock.name, expected: child.id, target: local.id }],
  });
  expect(advanced.ok).toBe(true);
  const after = await listRefs(db, scope.household);
  expect(await (await preview()).json()).toMatchObject({
    reviews: [
      {
        status: "stale",
        baseId: child.id,
        currentId: local.id,
        proposedId,
        conflicts: [{ class: "edit-edit", field: "qty", base: "1 g", ours: "3 g", theirs: "4 g" }],
      },
    ],
  });
  expect(await listRefs(db, scope.household)).toEqual(after);
  expect(await getVersion(db, scope.household, proposedId)).toBeUndefined();

  const restored = await commitVersions(db, scope.household, { moves: [{ ...stock, expected: local.id }] });
  expect(restored.ok).toBe(true);
  await refused(await post("exports", { scope, refs }), 409);
  expect(await (await preview()).json()).toMatchObject({
    reviews: [{ status: "stale", baseId: child.id, currentId: child.id, conflicts: [] }],
  });
});

test("returned Versions must survive parsing with all submitted fields and valid database text", async () => {
  const { scope, post, create } = await setup();
  const { id, files } = await create();
  const path = files[0]!.path;
  const review = (changes: object) =>
    post("preview", {
      scope,
      id,
      files: [{ path, contents: JSON.stringify({ ...child.body, versionId: child.id, ...changes }) }],
    });
  const implementation = child.body.implementation;
  // A literal key can disappear during record parsing, including inside an Implementation.
  await refused(await review({ lock: { ["__proto__"]: two.id } }), 422);
  await refused(
    await review({
      implementation: {
        ...implementation,
        params: {
          ["__proto__"]: { kind: "scale", default: "1 g" },
        },
      },
    }),
    422,
  );
  await refused(await review({ implementation: { ...implementation, name: "private-input\u0000" } }), 422);
  await refused(
    await review({
      implementation: {
        ...implementation,
        params: {
          ["private-input\u0000"]: { kind: "scale", default: "1 g" },
        },
      },
    }),
    422,
  );
  // Legitimate defaults still normalize and the same text is safe as a value.
  expect(await (await review({ implementation: { ...implementation, tags: [] } })).json()).toMatchObject({
    reviews: [{ status: "unchanged" }],
  });
  expect(await (await review({ implementation: { ...implementation, name: "__proto__" } })).json()).toMatchObject({
    reviews: [{ status: "proposed", diff: { changes: [{ fields: { name: { to: "__proto__" } } }] } }],
  });
});

test("the HTTP preview bounds input lists before diffing fresh and stale Versions", async () => {
  const { db, scope, post, create } = await setup();
  const { id, files } = await create();
  const implementation = (length: number) => ({
    ...child.body.implementation,
    nodes: [
      ...child.body.implementation.nodes,
      {
        kind: "discard" as const,
        id: "drain",
        in: Array.from({ length }, (_, i) => (i % 2 ? "water" : { from: "water" })),
      },
    ],
  });
  const review = (edit: object) =>
    post("preview", {
      scope,
      id,
      files: [
        {
          path: files[0]!.path,
          contents: JSON.stringify({ ...child.body, versionId: child.id, implementation: edit }),
        },
      ],
    });
  expect(await (await review(implementation(64))).json()).toMatchObject({ reviews: [{ status: "proposed" }] });
  await refused(await review(implementation(65)), 413);
  // The oversized malformed list must fail before schema validation builds an error per input.
  const invalid = (length: number) => ({
    ...child.body.implementation,
    nodes: [...child.body.implementation.nodes, { kind: "discard", id: "drain", in: Array.from({ length }, () => 1) }],
  });
  await refused(await review(invalid(1)), 422);
  await refused(await review(invalid(65)), 413);
  const local = version("many inputs", [child.id], {}, implementation(65));
  const moved = await commitVersions(db, scope.household, {
    versions: [local],
    moves: [{ name: stock.name, target: local.id, expected: stock.target }],
  });
  expect(moved.ok).toBe(true);
  const before = await listRefs(db, scope.household);
  await refused(await review(implementation(1)), 413);
  // A submitted subset need not compare the omitted Implementation.
  expect((await post("preview", { scope, id, files: [files[1]] })).status).toBe(200);
  expect(await listRefs(db, scope.household)).toEqual(before);
});

test("the preview bounds competing text across stale files without limiting ordinary proposals", async () => {
  const { db, scope, post } = await setup();
  const lines = (word: string, count: number) => Array.from({ length: count }, () => word).join("\n");
  const make = (name: string, note: string, parents: string[] = []) =>
    version(name, parents, {}, { id: name, nodes: [{ ...child.body.implementation.nodes[0]!, note }] });
  const baseText = lines("base", 333);
  const selected = ["left", "right"].map((name) => {
    const base = make(name, baseText);
    const local = make(name, lines("local", 333), [base.id]);
    return { base, local, ref: { name, target: base.id, seq: 1 } };
  });
  const initial = await commitVersions(db, scope.household, {
    versions: selected.map(({ base }) => base),
    moves: selected.map(({ ref }) => ({ ...ref, expected: null })),
  });
  expect(initial.ok).toBe(true);
  const exported = await post("exports", { scope, refs: selected.map(({ ref }) => ref) });
  expect(exported.status).toBe(201);
  const { id, files } = (await exported.json()) as { id: string; files: MirrorFile[] };
  const edited = (index: number, count: number) => ({
    path: files[index]!.path,
    contents: files[index]!.contents.replace(JSON.stringify(baseText), JSON.stringify(lines("private-input", count))),
  });
  const review = (...incoming: MirrorFile[]) => post("preview", { scope, id, files: incoming });
  expect(await (await review(edited(0, 2500))).json()).toMatchObject({ reviews: [{ status: "proposed" }] });

  const moved = await commitVersions(db, scope.household, {
    versions: selected.map(({ local }) => local),
    moves: selected.map(({ local, ref }) => ({ name: ref.name, target: local.id, expected: ref.target })),
  });
  expect(moved.ok).toBe(true);
  const before = await listRefs(db, scope.household);
  // Two competing notes, each with 333 base, 333 current and 334 returned lines.
  expect(await (await review(edited(0, 334), edited(1, 334))).json()).toMatchObject({
    reviews: [
      { status: "stale", conflicts: [{ field: "note" }] },
      { status: "stale", conflicts: [{ field: "note" }] },
    ],
  });
  await refused(await review(edited(0, 334), edited(1, 335)), 413);
  await refused(await review(edited(0, 1335)), 413);
  expect((await review(edited(1, 335))).status).toBe(200);
  expect(await listRefs(db, scope.household)).toEqual(before);
});

test("sign-out while waiting on membership prevents reads, exports and removal", async () => {
  const { db, database, app, mine, scope, signUp, post, create } = await setup();
  const { id, files } = await create();
  const member = await signUp("cook", scope.household);
  const waiting = await db.transaction(async (tx) => {
    await tx.select().from(schema.member).where(eq(schema.member.userId, scope.account)).for("update");
    const requests = [
      post("exports", { scope, refs }),
      post("records", { scope }),
      post("preview", { scope, id, files }),
      post("forget", { scope, id }),
    ];
    const blocked = async () =>
      (
        await database.app.query(
          "select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
        )
      ).rowCount;
    await expect.poll(blocked, { timeout: 5000 }).toBe(requests.length);
    const signedOut = await app.request("/api/auth/sign-out", {
      method: "POST",
      headers: { Cookie: mine.session, Origin: "http://localhost", "Content-Type": "application/json" },
      body: "{}",
    });
    expect(signedOut.status).toBe(200);
    return requests;
  });
  for (const result of await Promise.all(waiting)) await refused(result, 404);
  expect(await (await post("records", { scope: member.scope }, member.session)).json()).toEqual({
    records: [{ id, refs }],
    next: null,
  });
});

test("an unrelated head cannot supply a merge base or expose the other recipe", async () => {
  const { db, scope, post, create } = await setup();
  const { id, files } = await create();
  const unrelated = version("private-input", [], {}, { id: "stock" });
  const moved = await commitVersions(db, scope.household, {
    versions: [unrelated],
    moves: [{ name: stock.name, expected: child.id, target: unrelated.id }],
  });
  expect(moved.ok).toBe(true);
  await refused(await post("preview", { scope, id, files }), 409);
});

test("all operations bind the session and current household, even with a valid record id", async () => {
  const { db, mine, scope, signUp, theirs, post, create } = await setup();
  const { id, files } = await create();
  const member = await signUp("cook", scope.household);
  const actions = [
    ["exports", { refs }],
    ["preview", { id, files }],
    ["records", {}],
    ["forget", { id }],
  ] as const;
  for (const [action, body] of actions) {
    await refused(await post(action, { ...body, scope }, ""), 401);
    await refused(await post(action, { ...body, scope }, member.session), 404);
    await refused(await post(action, { ...body, scope: { ...scope, household: theirs.scope.household } }), 404);
    await refused(await post(action, body), 422);
  }
  expect(await (await post("records", { scope: theirs.scope }, theirs.session)).json()).toEqual({
    records: [],
    next: null,
  });
  await refused(await post("preview", { scope: theirs.scope, id, files }, theirs.session), 404);
  await refused(await post("forget", { scope: theirs.scope, id }, theirs.session), 404);

  await db.delete(schema.member).where(eq(schema.member.userId, mine.scope.account));
  for (const [action, body] of actions) await refused(await post(action, { ...body, scope }), 404);
  expect(await (await post("records", { scope: member.scope }, member.session)).json()).toEqual({
    records: [{ id, refs }],
    next: null,
  });
});

test("refuses ambiguous, incomplete, duplicate, draft, oversized and stale selections without creating a record", async () => {
  const { scope, post, mine } = await setup();
  const valid = JSON.stringify({ scope, refs });
  await refused(await post("exports", valid, mine.session, "text/plain"), 415);
  await refused(await post("exports", valid.replace('"seq":2', '"seq":1,"seq":2')), 400);
  await refused(await post("exports", valid.replace('"seq":2', '"seq":2.00000000000000001')), 400);
  await refused(await post("exports", "x".repeat(MAX_BODY_BYTES + 1)), 413);
  for (const selection of [
    [],
    [{ name: stock.name, target: child.id }],
    [{ ...stock, seq: 0 }],
    [{ ...stock, name: "draft/stock" }],
    [stock, stock],
    [stock, { ...stock, name: "other" }],
    [soup],
    Array.from({ length: 101 }, () => stock),
  ])
    await refused(await post("exports", { scope, refs: selection }), 422);
  for (const stale of [
    { ...stock, name: "private-input" },
    { ...stock, target: one.id },
    { ...soup, seq: 1 },
  ]) {
    await refused(await post("exports", { scope, refs: [stale] }), 409);
  }
  await refused(await post("exports", { scope, refs, remote: "private-input" }), 422);
  expect(await (await post("records", { scope })).json()).toEqual({ records: [], next: null });
});

test("preview accepts only the recorded selection and forgetting it leaves other exports and library history intact", async () => {
  const { db, scope, post, create } = await setup();
  const before = await listRefs(db, scope.household);
  const { id, files } = await create();
  const other = await create();
  const file = files[0]!;
  for (const incoming of [
    [],
    Array.from({ length: 101 }, () => null),
    [file, file],
    [{ ...file, path: "../private-input" }],
    [{ ...file, contents: "private-input" }],
    [{ ...file, contents: file.contents.replace(child.id, one.id) }],
    [{ ...file, contents: file.contents.replace('"1 g"', '"1 g", "qty": "2 g"') }],
  ])
    await refused(await post("preview", { scope, id, files: incoming }), 422);
  await refused(await post("preview", { scope, id, files, refs }), 422);
  await refused(await post("forget", { scope, id, files }), 422);
  expect((await post("forget", { scope, id })).status).toBe(204);
  await refused(await post("forget", { scope, id }), 404);
  await refused(await post("preview", { scope, id, files }), 404);
  expect(await (await post("records", { scope })).json()).toEqual({ records: [{ id: other.id, refs }], next: null });
  expect((await post("preview", { scope, id: other.id, files })).status).toBe(200);
  expect(await listRefs(db, scope.household)).toEqual(before);
  expect(await getVersion(db, scope.household, one.id)).toEqual(one.body);
});

test("the household can page through its export ids after restart", async () => {
  const { db, scope, post, restart } = await setup();
  const actor = { userId: scope.account, householdId: scope.household };
  const ids: string[] = [];
  for (let i = 0; i < 26; i++) ids.push((await createMirrorRecord(db, actor, refs))!.id);
  ids.sort(compareCodeUnits);
  restart();
  const first = await post("records", { scope });
  expect(await first.json()).toEqual({ records: ids.slice(0, 25).map((id) => ({ id, refs })), next: ids[24] });
  const last = await post("records", { scope, after: ids[24] });
  expect(await last.json()).toEqual({ records: [{ id: ids[25], refs }], next: null });
  await refused(await post("records", { scope, after: "private-input" }), 422);
});
