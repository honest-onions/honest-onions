import { localReferenceId } from "@honestonions/recipe-schema";
import { schema } from "@honestonions/db";
import { startTestServer, type TestDatabase, type TestServer } from "@honestonions/db/testing";
import { beforeAll, describe, expect, test } from "vitest";
import {
  edit,
  emptyReplica,
  receive,
  rowKey,
  sync,
  view,
  type Changes,
  type Fields,
  type Op,
  type Replica,
  type Row,
} from "../src/index.ts";

const HOME = "00000000-0000-4000-8000-000000000001";
const NEIGHBOR = "00000000-0000-4000-8000-000000000002";
const MILK = "00000000-0000-4000-8000-000000000010";
const OTHER_MILK = "00000000-0000-4000-8000-000000000011";
const SEED = "00000000-0000-4000-8000-000000000020";
const PHONE = "00000000-0000-4000-8000-000000000021";
const TABLET = "00000000-0000-4000-8000-000000000022";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
  return () => server.stop();
}, 60_000);

type Database = TestDatabase["db"];

async function freshDatabase() {
  const database = await server.freshDatabase();
  await database.db.insert(schema.namespace).values([HOME, NEIGHBOR].map((id) => ({ id, kind: "household" })));
  return database.db;
}

const put = (opId: string, fields: Fields, rowId = MILK): Op => ({ type: "put", opId, kind: "grocery", rowId, fields });
const item = (fields: Fields, rowId = MILK): Row => ({ kind: "grocery", rowId, fields, deleted: false });
const deleted: Row = { kind: "grocery", rowId: MILK, fields: {}, deleted: true };

async function exchange(db: Database, device: Replica, household = HOME) {
  const { cursor, pending } = device;
  const changes = await sync(db, household, { cursor, ops: pending });
  return receive(device, pending, changes);
}

async function twoWithMilk() {
  const db = await freshDatabase();
  const phone = await exchange(db, edit(emptyReplica, put(SEED, { text: "milk", checked: false })));
  const tablet = await exchange(db, emptyReplica);
  expect(view(phone, "grocery")).toEqual([item({ text: "milk", checked: false })]);
  expect(tablet).toEqual(phone);
  return { db, phone, tablet };
}

// A pull from zero includes tombstones. The server orders by sequence, while view orders by row id.
async function checkCopies(db: Database, household: string, devices: Replica[], expected: Changes) {
  const snapshot = await sync(db, household, { cursor: 0, ops: [] });
  expect(snapshot.cursor).toBe(expected.cursor);
  expect(snapshot.rows).toHaveLength(expected.rows.length);
  expect(snapshot.rows).toEqual(expect.arrayContaining([...expected.rows]));
  const confirmed = new Map(snapshot.rows.map((row) => [rowKey(row.kind, row.rowId), row]));
  for (const device of devices) {
    expect(device).toEqual({ cursor: snapshot.cursor, confirmed, pending: [] });
    expect(view(device, "grocery")).toEqual(expected.rows.filter((row) => !row.deleted));
  }
}

describe.each(["phone", "tablet"])("offline groceries when the %s reconnects first", (first) => {
  async function reconnect(db: Database, phone: Replica, tablet: Replica, expected: Changes, loseReply = false) {
    const [early, late]: [Replica, Replica] = first === "phone" ? [phone, tablet] : [tablet, phone];
    expect(early.pending).toHaveLength(1);
    expect(late.pending).toHaveLength(1);
    const changes = await sync(db, HOME, { cursor: early.cursor, ops: early.pending });
    expect(changes.cursor).toBe(early.cursor + 1);
    expect(changes.rows.filter((row) => !row.deleted)).toEqual(view(early, "grocery"));
    // Losing the reply leaves the old cursor and the exact same operation queued for retry.
    const firstDevice = loseReply ? early : receive(early, early.pending, changes);
    const second = await exchange(db, late);
    const caughtUp = await exchange(db, firstDevice);
    await checkCopies(db, HOME, [caughtUp, second], expected);
  }

  test("a tick and a rename both survive", async () => {
    const { db, phone, tablet } = await twoWithMilk();
    const ticked = edit(phone, put(PHONE, { checked: true }));
    const renamed = edit(tablet, put(TABLET, { text: "whole milk" }));
    expect(view(ticked, "grocery")).toEqual([item({ text: "milk", checked: true })]);
    expect(view(renamed, "grocery")).toEqual([item({ text: "whole milk", checked: false })]);
    await reconnect(db, ticked, renamed, { cursor: 3, rows: [item({ text: "whole milk", checked: true })] });
  });

  test.each([
    { history: "two renames", loseReply: false },
    { history: "two renames and a retry after a lost reply", loseReply: true },
  ])("$history keep the last distinct rename received", async ({ loseReply }) => {
    const { db, phone, tablet } = await twoWithMilk();
    const a = edit(phone, put(PHONE, { text: "oat milk" }));
    const b = edit(tablet, put(TABLET, { text: "soy milk" }));
    const text = first === "phone" ? "soy milk" : "oat milk";
    await reconnect(db, a, b, { cursor: 3, rows: [item({ text, checked: false })] }, loseReply);
  });

  test("a stale tick cannot revive a deleted item", async () => {
    const { db, phone, tablet } = await twoWithMilk();
    const removed = edit(phone, { type: "delete", opId: PHONE, kind: "grocery", rowId: MILK });
    const ticked = edit(tablet, put(TABLET, { checked: true }));
    await reconnect(db, removed, ticked, { cursor: first === "phone" ? 2 : 3, rows: [deleted] });
  });

  test("independent adds of one Product leave two items", async () => {
    const db = await freshDatabase();
    const fields = { product: localReferenceId("p", "milk"), checked: false };
    const phone = edit(emptyReplica, put(PHONE, fields));
    const tablet = edit(emptyReplica, put(TABLET, fields, OTHER_MILK));
    await reconnect(db, phone, tablet, { cursor: 2, rows: [item(fields), item(fields, OTHER_MILK)] });
  });
});

test("reusing row and operation ids across households isolates edits, retries and deletes", async () => {
  const db = await freshDatabase();
  const home = await exchange(db, edit(emptyReplica, put(PHONE, { text: "milk" })));
  const neighbor = await exchange(db, emptyReplica, NEIGHBOR);
  expect(neighbor).toEqual(emptyReplica);
  const other = await exchange(db, edit(neighbor, put(PHONE, { text: "rice" })), NEIGHBOR);
  const removed = edit(home, { type: "delete", opId: TABLET, kind: "grocery", rowId: MILK });
  await exchange(db, removed);
  const retried = await exchange(db, removed);
  const ticked = await exchange(db, edit(other, put(TABLET, { checked: true })), NEIGHBOR);
  await checkCopies(db, HOME, [retried], { cursor: 2, rows: [deleted] });
  await checkCopies(db, NEIGHBOR, [ticked], { cursor: 2, rows: [item({ text: "rice", checked: true })] });
});
