import { randomUUID } from "node:crypto";
import { schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestDatabase, type TestServer } from "@honestonions/db/testing";
import { sync, withHouseholdSync, type Fields } from "@honestonions/household-sync";
import { eq } from "drizzle-orm";
import { beforeAll, expect, test } from "vitest";
import { fullDocument } from "../src/document.ts";
import { groceryHouseholds } from "./grocery-fixture.ts";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
  return () => server.stop();
}, 60_000);

const path = "/grocery/sync";
const put = (fields: Fields, rowId: string = randomUUID()) => ({
  type: "put" as const,
  kind: "grocery",
  rowId,
  opId: randomUUID(),
  fields,
});
const remove = (rowId: string) => ({ type: "delete", kind: "grocery", rowId, opId: randomUUID() });

async function refused(response: Response, status = 422) {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toContain("application/problem+json");
  const problem: unknown = await response.json();
  expect(problem).toMatchObject({ status });
  expect(JSON.stringify(problem)).not.toContain("private");
  return problem;
}

test("the request and reply describe the same nonnegative Postgres integer cursor", () => {
  const schemas = fullDocument().components?.schemas;
  const cursor = { type: "integer", minimum: 0, maximum: 2_147_483_647 };
  expect(schemas).toMatchObject({
    GrocerySyncRequest: { properties: { cursor } },
    GroceryChanges: { properties: { cursor } },
  });
});

// Each race has a fresh database. Wait until all requests have reached the held row lock.
async function waitForWriters(database: TestDatabase, count = 1) {
  const blocked = async () =>
    (
      await database.app.query(
        "select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
      )
    ).rowCount;
  await expect.poll(blocked, { timeout: 5000 }).toBe(count);
}

test("moving households while waiting for the clock cancels the old queue without acknowledging writes", async () => {
  const database = await server.freshDatabase();
  const { mine, theirs, send, db, addText } = await groceryHouseholds(database);
  await addText("private");
  const read = () => sync(db, mine.id, { cursor: 0, ops: [] });
  const original = await read();
  const add = put({ text: "milk" });
  const { response } = await withHouseholdSync(db, mine.id, async (tx) => {
    const response = send("POST", path, { ...mine.scope, cursor: 0, ops: [add] });
    await waitForWriters(database);
    await tx.update(schema.member).set({ householdId: theirs.id }).where(eq(schema.member.userId, mine.scope.account));
    return { response };
  });

  await refused(await response, 404);
  expect(await read()).toEqual(original);
  expect(
    await withNamespace(db, mine.id, (tx) =>
      tx.$count(schema.householdSyncOps, eq(schema.householdSyncOps.opId, add.opId)),
    ),
  ).toBe(0);
  expect(await sync(db, theirs.id, { cursor: 0, ops: [] })).toEqual({ cursor: 0, rows: [] });
});

test.each(["moving households", "signing out"])(
  "%s while grocery writes wait for the clock cancels all web and device edits",
  async (change) => {
    const database = await server.freshDatabase();
    const { app, mine, theirs, send, db, addText } = await groceryHouseholds(database);
    const tick = await addText("onions");
    const removeId = await addText("carrots");
    const clear = await addText("rice");
    expect((await send("PATCH", "/grocery/" + clear, { checked: true })).status).toBe(204);
    const started = await send("POST", "/cooks", { ref: "pie-dough", serveBy: "2030-05-12T18:00:00Z" });
    expect(started.status).toBe(201);
    const { id: cook } = (await started.json()) as { id: string };

    const read = () => sync(db, mine.id, { cursor: 0, ops: [] });
    const count = () => withNamespace(db, mine.id, (tx) => tx.$count(schema.householdSyncOps));
    const before = await read();
    const opsBefore = await count();
    const pending = await withHouseholdSync(db, mine.id, async (tx) => {
      const requests = [
        send("POST", "/grocery", { text: "private" }),
        send("POST", "/grocery/from-recipe", { ref: "pie-dough" }),
        send("POST", "/grocery/from-cook", { cook }),
        send("PATCH", "/grocery/" + tick, { checked: true }),
        send("DELETE", "/grocery/" + removeId),
        send("POST", "/grocery/clear-checked"),
        send("POST", path, { ...mine.scope, cursor: before.cursor, ops: [put({ text: "private" })] }),
      ];
      await waitForWriters(database, requests.length);
      if (change === "moving households") {
        await tx
          .update(schema.member)
          .set({ householdId: theirs.id })
          .where(eq(schema.member.userId, mine.scope.account));
      } else {
        const logout = await app.request("/api/auth/sign-out", {
          method: "POST",
          headers: { Cookie: mine.session, Origin: "http://localhost", "Content-Type": "application/json" },
          body: "{}",
        });
        expect(logout.status).toBe(200);
      }
      return requests;
    });
    for (const response of pending) await refused(await response, 404);
    expect(await read()).toEqual(before);
    expect(await count()).toBe(opsBefore);
    expect(await sync(db, theirs.id, { cursor: 0, ops: [] })).toEqual({ cursor: 0, rows: [] });
  },
);

test("membership and session stay stable until an authorized exchange commits", async () => {
  const database = await server.freshDatabase();
  const { mine, send, db, addText } = await groceryHouseholds(database);
  const rowId = await addText("milk");
  const { response } = await withNamespace(db, mine.id, async (tx) => {
    const rows = schema.householdSyncRows;
    await tx.select().from(rows).where(eq(rows.rowId, rowId)).for("update");
    const response = send("POST", path, { ...mine.scope, cursor: 1, ops: [put({ checked: true }, rowId)] });
    await waitForWriters(database);
    // Neither a move nor a sign-out can change access halfway through the exchange.
    await expect(
      db
        .select()
        .from(schema.member)
        .where(eq(schema.member.userId, mine.scope.account))
        .for("no key update", { noWait: true }),
    ).rejects.toMatchObject({ cause: { code: "55P03" } });
    await expect(
      db
        .select({ id: schema.session.id })
        .from(schema.session)
        .where(eq(schema.session.userId, mine.scope.account))
        .for("update", { noWait: true }),
    ).rejects.toMatchObject({ cause: { code: "55P03" } });
    return { response };
  });
  expect((await response).status).toBe(200);
  const removed = await db.delete(schema.member).where(eq(schema.member.userId, mine.scope.account)).returning();
  expect(removed).toHaveLength(1);
});

test("only the signed-in account in the queue's original household can exchange its edits", async () => {
  const { app, db, mine, theirs, signUp, send, items } = await groceryHouseholds(await server.freshDatabase());
  const cook = await signUp("cook", mine.id);
  const add = put({ text: "private" });
  const request = { ...mine.scope, cursor: 0, ops: [add] };
  await refused(await send("POST", path, request, ""), 401);
  await refused(await send("POST", path, request, cook.session), 404);
  await refused(await send("POST", path, request, theirs.session), 404);
  await refused(await send("POST", path, { ...request, household: theirs.id }), 404);
  await refused(await send("POST", path, { ...request, account: undefined }));
  await refused(await send("POST", path, { ...request, household: undefined }));
  expect(await items()).toEqual([]);
  expect(await items(theirs.session)).toEqual([]);

  const row = { kind: "grocery", rowId: add.rowId, deleted: false, fields: add.fields };
  const created = await send("POST", path, request);
  expect(await created.json()).toEqual({ cursor: 1, rows: [row] });
  const read = { cursor: 0, ops: [] };
  expect(await (await send("POST", path, { ...cook.scope, ...read }, cook.session)).json()).toEqual({
    cursor: 1,
    rows: [row],
  });
  expect(await (await send("POST", path, { ...theirs.scope, ...read }, theirs.session)).json()).toEqual({
    cursor: 0,
    rows: [],
  });
  // Both IDs are local to the household.
  const other = { ...theirs.scope, cursor: 0, ops: [{ ...add, fields: { text: "rice" } }] };
  expect(await (await send("POST", path, other, theirs.session)).json()).toEqual({
    cursor: 1,
    rows: [{ ...row, fields: { text: "rice" } }],
  });
  expect(await items()).toMatchObject([{ text: "private" }]);

  await db.delete(schema.member).where(eq(schema.member.userId, cook.scope.account));
  await refused(await send("POST", path, { ...cook.scope, ...read }, cook.session), 404);
  const logout = await app.request("/api/auth/sign-out", {
    method: "POST",
    headers: { Cookie: mine.session, Origin: "http://localhost", "Content-Type": "application/json" },
    body: "{}",
  });
  expect(logout.status).toBe(200);
  await refused(await send("POST", path, request), 401);
});

test("rejects malformed or oversized queues, duplicate operation IDs and attempted server-field writes", async () => {
  const { mine, send, db } = await groceryHouseholds(await server.freshDatabase());
  const add = put({ text: "private" });
  const base = { ...mine.scope, cursor: 0, ops: [add] };
  const invalid = async (patch: object) => refused(await send("POST", path, { ...base, ...patch }));
  for (const cursor of [-1, 0.5, 1, 2_147_483_648, "0"]) await invalid({ cursor });
  await invalid({ ops: Array.from({ length: 257 }, () => put({ text: "onions" })) });
  await invalid({ ops: [add, { ...add, opId: add.opId.toUpperCase() }] });
  await invalid({ namespaceId: mine.id });
  for (const patch of [
    { opId: "bad" },
    { rowId: "bad" },
    { type: "replace" },
    { kind: "pantry" },
    { seq: 4 },
    { type: "delete" },
    { deleted: true },
    { fields: {} },
    { fields: null },
  ])
    await invalid({ ops: [{ ...add, ...patch }] });
  for (const fields of [
    { text: "" },
    { text: "   " },
    { text: "x".repeat(1025) },
    { text: "x\u0000" },
    { text: "x\ud800" },
    { text: false },
    { text: null },
    { checked: 1 },
    { checked: null },
    { checked: "true" },
    { text: "private", product: null },
    { text: "private", product: "p-s5n6zst43dr" },
    { text: "private", "source:1": "{}" },
    { checked: false, ["__proto__"]: "private" },
  ])
    await invalid({ ops: [{ ...add, fields }] });
  expect(await sync(db, mine.id, { cursor: 0, ops: [] })).toEqual({ cursor: 0, rows: [] });
  expect(await withNamespace(db, mine.id, (tx) => tx.$count(schema.householdSyncOps))).toBe(0);
});

test("a late invalid edit rolls back earlier edits and IDs, including a recipe untick and its absorbed row", async () => {
  const { mine, send, db, addRecipe, items } = await groceryHouseholds(await server.freshDatabase());
  const [rowId] = await addRecipe("pie-dough");
  if (!rowId) throw new Error("missing recipe item");
  expect((await send("PATCH", "/grocery/" + rowId, { checked: true })).status).toBe(204);
  await addRecipe("pie-dough");
  const original = await items();
  const read = () => sync(db, mine.id, { cursor: 0, ops: [] });
  const before = await read();
  const count = () => withNamespace(db, mine.id, (tx) => tx.$count(schema.householdSyncOps));
  const originalCount = await count();
  const add = put({ text: "private", checked: true });
  const untick = put({ checked: false }, rowId);
  const post = (ops: unknown[]) => send("POST", path, { ...mine.scope, cursor: before.cursor, ops });
  for (const bad of [put({ checked: false }), put({ text: "private", checked: true }, rowId)]) {
    expect(await refused(await post([add, untick, bad]))).toMatchObject({
      errors: [{ pointer: "/body/ops/2/fields" }],
    });
    expect(await read()).toEqual(before);
    expect(await count()).toBe(originalCount);
    expect(await items()).toEqual(original);
  }
  const accepted = await post([add, untick]);
  expect(accepted.status).toBe(200);
  expect((await read()).cursor).toBe(before.cursor + 3);
  expect(await items()).toContainEqual(expect.objectContaining({ id: add.rowId, text: "private", checked: true }));
});

test("sends only changed grocery rows in server order and keeps the cursor on an empty grocery pull", async () => {
  const { mine, send, db, addText, items } = await groceryHouseholds(await server.freshDatabase());
  const first = put({ text: "onions" });
  const pantry = () =>
    sync(db, mine.id, { cursor: 0, ops: [{ ...put({ text: "private" }, first.rowId), kind: "pantry" }] });
  const post = async (cursor: number, ops: unknown[] = []) => {
    const response = await send("POST", path, { ...mine.scope, cursor, ops });
    expect(response.status).toBe(200);
    return response.json();
  };
  await pantry();
  expect(await post(0)).toEqual({ cursor: 0, rows: [] });
  const row = { kind: "grocery", rowId: first.rowId, deleted: false, fields: first.fields };
  expect(await post(0, [first])).toEqual({ cursor: 2, rows: [row] });
  await pantry();
  expect(await post(0)).toEqual({ cursor: 2, rows: [row] });
  expect(await post(2)).toEqual({ cursor: 2, rows: [] });
  const second = await addText("peas");
  const rename = put({ text: "red onions" }, first.rowId);
  const tick = put({ checked: true }, first.rowId);
  const edited = { ...row, fields: { text: "red onions", checked: true } };
  expect(await post(2, [rename, tick])).toEqual({
    cursor: 6,
    rows: [{ ...row, rowId: second, fields: { text: "peas", checked: false } }, edited],
  });
  expect(await items()).toMatchObject([{ id: first.rowId, ...edited.fields }, { id: second }]);
  const tombstone = { ...row, fields: {}, deleted: true };
  const stale = put({ checked: false }, first.rowId);
  expect(await post(6, [remove(first.rowId), stale])).toEqual({ cursor: 7, rows: [tombstone] });
  expect(await post(7, [stale, put({ text: "new name" }, first.rowId)])).toEqual({ cursor: 7, rows: [] });
  expect(await items()).toMatchObject([{ id: second }]);
});

test("retries an ordered add, rename and tick without overwriting a newer name", async () => {
  const { mine, send, items } = await groceryHouseholds(await server.freshDatabase());
  const add = put({ text: "milk" });
  const { rowId } = add;
  const ops = [add, put({ text: "oat milk" }, rowId), put({ checked: true }, rowId)];
  const retry = () => send("POST", path, { ...mine.scope, cursor: 0, ops });
  expect((await retry()).status).toBe(200);
  expect(await items()).toMatchObject([{ id: rowId, text: "oat milk", checked: true }]);
  const later = { ...mine.scope, cursor: 3, ops: [put({ text: "soy milk" }, rowId)] };
  expect((await send("POST", path, later)).status).toBe(200);
  expect(await (await retry()).json()).toEqual({
    cursor: 4,
    rows: [{ rowId, kind: "grocery", deleted: false, fields: { text: "soy milk", checked: true } }],
  });
});
