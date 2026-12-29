import { localReferenceId } from "@honestonions/recipe-schema";
import { randomUUID } from "node:crypto";
import { checkConventions, migrate, schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestDatabase, type TestServer } from "@honestonions/db/testing";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  edit,
  emptyReplica,
  receive,
  sync,
  view,
  withHouseholdSync,
  type Fields,
  type Op,
  type Replica,
} from "../src/index.ts";

const HOME = "00000000-0000-4000-8000-000000000001";
const NEIGHBOR = "00000000-0000-4000-8000-000000000002";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(async () => {
  await server.stop();
});

async function freshDatabase(): Promise<TestDatabase> {
  const database = await server.freshDatabase();
  await database.db.insert(schema.namespace).values([HOME, NEIGHBOR].map((id) => ({ id, kind: "household" })));
  return database;
}

/** A device of one household: it edits its own copy and syncs when told to. */
function device(database: TestDatabase, household = HOME) {
  let replica: Replica = emptyReplica;
  return {
    put(rowId: string, fields: Fields, kind = "grocery") {
      replica = edit(replica, { type: "put", opId: randomUUID(), kind, rowId, fields });
    },
    remove(rowId: string, kind = "grocery") {
      replica = edit(replica, { type: "delete", opId: randomUUID(), kind, rowId });
    },
    async sync() {
      const sent = replica.pending;
      const changes = await sync(database.db, household, { cursor: replica.cursor, ops: sent });
      replica = receive(replica, sent, changes);
    },
    /** A sync whose answer never arrives. */
    async syncAndLoseTheAnswer() {
      await sync(database.db, household, { cursor: replica.cursor, ops: replica.pending });
    },
    list: (kind = "grocery") => view(replica, kind).map((row) => ({ id: row.rowId, ...row.fields })),
    queued: () => replica.pending.length,
  };
}

/** Two devices that both hold one unticked item, "milk". */
async function twoWithMilk(database: TestDatabase) {
  const [phone, tablet] = [device(database), device(database)];
  const milk = randomUUID();
  phone.put(milk, { text: "milk", checked: false });
  await phone.sync();
  await tablet.sync();
  return { phone, tablet, milk };
}

describe("offline edits, then reconnect", () => {
  const orders = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];

  test.each(orders)("three devices lose nothing, syncing in the order %i %i %i", async (a, b, c) => {
    const database = await freshDatabase();
    const { phone, tablet, milk } = await twoWithMilk(database);
    const laptop = device(database);
    await laptop.sync();

    phone.put(milk, { checked: true });
    tablet.put(milk, { text: "whole milk" });
    const eggs = randomUUID();
    laptop.put(eggs, { text: "eggs", checked: false });

    const devices = [phone, tablet, laptop];
    for (const index of [a, b, c]) await devices[index]?.sync();
    for (const one of devices) await one.sync();

    const expected = [
      { id: milk, text: "whole milk", checked: true },
      { id: eggs, text: "eggs", checked: false },
    ].sort((x, y) => (x.id < y.id ? -1 : 1));
    for (const one of devices) {
      expect(one.list()).toEqual(expected);
      expect(one.queued()).toBe(0);
    }
  });

  test("two recipes added to one item on two devices are both kept", async () => {
    const database = await freshDatabase();
    const { phone, tablet, milk } = await twoWithMilk(database);

    phone.put(milk, { "source:a": "pancakes" });
    tablet.put(milk, { "source:b": "custard" });
    await phone.sync();
    await tablet.sync();
    await phone.sync();

    expect(phone.list()[0]).toMatchObject({ "source:a": "pancakes", "source:b": "custard" });
    expect(tablet.list()).toEqual(phone.list());
  });

  test("a resent edit is applied once, so it can't undo a later one", async () => {
    const database = await freshDatabase();
    const { phone, tablet, milk } = await twoWithMilk(database);

    phone.put(milk, { checked: true });
    await phone.syncAndLoseTheAnswer();
    await tablet.sync();
    tablet.put(milk, { checked: false });
    await tablet.sync();
    await phone.sync();

    expect(phone.queued()).toBe(0);
    expect(phone.list()[0]).toMatchObject({ checked: false });
  });

  test.each(["delete first", "edit first"])("a delete wins over a concurrent edit (%s)", async (order) => {
    const database = await freshDatabase();
    const { phone, tablet, milk } = await twoWithMilk(database);

    phone.remove(milk);
    tablet.put(milk, { checked: true });
    for (const one of order === "delete first" ? [phone, tablet] : [tablet, phone]) await one.sync();
    await phone.sync();
    await tablet.sync();

    expect(phone.list()).toEqual([]);
    expect(tablet.list()).toEqual([]);
  });
});

describe("limits of the design", () => {
  test("in one field the last to arrive wins, even if it was edited first", async () => {
    const database = await freshDatabase();
    const { phone, tablet, milk } = await twoWithMilk(database);

    phone.put(milk, { text: "edited first, synced last" });
    tablet.put(milk, { text: "edited last, synced first" });
    await tablet.sync();
    await phone.sync();
    await tablet.sync();

    expect(tablet.list()[0]).toMatchObject({ text: "edited first, synced last" });
  });

  test("one Product added on two devices offline makes two items", async () => {
    const database = await freshDatabase();
    const [phone, tablet] = [device(database), device(database)];

    phone.put(randomUUID(), { product: localReferenceId("p", "butter") });
    tablet.put(randomUUID(), { product: localReferenceId("p", "butter") });
    await phone.sync();
    await tablet.sync();

    expect(tablet.list()).toHaveLength(2);
  });
});

describe("households", () => {
  test("a household never receives or changes another's rows", async () => {
    const database = await freshDatabase();
    const { milk } = await twoWithMilk(database);
    const neighbor = device(database, NEIGHBOR);

    await neighbor.sync();
    expect(neighbor.list()).toEqual([]);

    neighbor.put(milk, { text: "not yours" });
    await neighbor.sync();
    const home = device(database);
    await home.sync();

    expect(home.list()).toEqual([{ id: milk, text: "milk", checked: false }]);
    expect(neighbor.list()).toEqual([{ id: milk, text: "not yours" }]);
  });

  test("the tables meet the database's conventions", async () => {
    const database = await freshDatabase();
    const client = await database.migrator.connect();
    try {
      expect(await checkConventions(client)).toEqual([]);
    } finally {
      client.release();
    }
  });
});

describe("cursors and other state", () => {
  test("a device pulling while others push misses nothing", async () => {
    const database = await freshDatabase();
    const reader = device(database);
    const writers = Array.from({ length: 8 }, (_, index) => {
      const writer = device(database);
      writer.put(randomUUID(), { text: `item ${index}` });
      return writer;
    });

    await Promise.all(writers.flatMap((writer) => [writer.sync(), reader.sync()]));
    await reader.sync();

    expect(reader.list()).toHaveLength(8);
  });

  test("a pantry syncs with no code of its own", async () => {
    const database = await freshDatabase();
    const [phone, tablet] = [device(database), device(database)];
    const flour = randomUUID();

    phone.put(flour, { product: localReferenceId("p", "flour"), amount: "2 kg" }, "pantry");
    await phone.sync();
    await tablet.sync();

    expect(tablet.list("pantry")).toEqual([{ id: flour, product: localReferenceId("p", "flour"), amount: "2 kg" }]);
    expect(tablet.list()).toEqual([]);
  });
});

describe("migrated sync storage", () => {
  const { householdSyncClock: clock, householdSyncRows: rows, householdSyncOps: ops } = schema;
  const milk = {
    type: "put",
    kind: "grocery",
    rowId: randomUUID(),
    opId: randomUUID(),
    fields: { text: "milk", "source:a": null },
  } satisfies Op;

  test("RLS hides every table without a matching namespace, even without an application filter", async () => {
    const { db } = await freshDatabase();
    await sync(db, HOME, { cursor: 0, ops: [milk] });
    for (const table of [clock, rows, ops]) {
      const all = sql`select * from ${table}`;
      expect((await withNamespace(db, HOME, (tx) => tx.execute(all))).rows).toHaveLength(1);
      expect((await withNamespace(db, NEIGHBOR, (tx) => tx.execute(all))).rows).toEqual([]);
      expect((await db.execute(all)).rows).toEqual([]);
    }
  });

  test("writes require both a matching tenant and an existing namespace", async () => {
    const { db } = await freshDatabase();
    const unknown = randomUUID();
    for (const [tenant, namespace, code] of [
      [HOME, NEIGHBOR, "42501"],
      [unknown, unknown, "23503"],
    ] as const) {
      for (const insert of [
        sql`insert into ${clock} (namespace_id) values (${namespace})`,
        sql`insert into ${ops} (namespace_id, op_id) values (${namespace}, ${milk.opId})`,
        sql`insert into ${rows} (namespace_id, kind, row_id, fields, deleted, seq)
          values (${namespace}, 'grocery', ${milk.rowId}, '{}', false, 1)`,
      ]) {
        await expect(withNamespace(db, tenant, (tx) => tx.execute(insert))).rejects.toMatchObject({ cause: { code } });
      }
    }
  });

  test("the app role cannot delete sync records or rewrite operation IDs", async () => {
    const { db } = await freshDatabase();
    await sync(db, HOME, { cursor: 0, ops: [{ type: "delete", kind: milk.kind, rowId: milk.rowId, opId: milk.opId }] });
    for (const query of [
      sql`delete from ${clock}`,
      sql`delete from ${rows}`,
      sql`delete from ${ops}`,
      sql`update ${ops} set op_id = gen_random_uuid()`,
    ]) {
      await expect(withNamespace(db, HOME, (tx) => tx.execute(query))).rejects.toMatchObject({
        cause: { code: "42501" },
      });
    }
  });

  test("a row has a kind, a positive sequence, a flat field map and no fields after deletion", async () => {
    const { db } = await freshDatabase();
    function insert(fields: string, deleted = false, seq = 1, kind = "grocery") {
      return withNamespace(db, HOME, (tx) =>
        tx.execute(sql`
        insert into ${rows} (namespace_id, kind, row_id, fields, deleted, seq)
        values (${HOME}, ${kind}, ${milk.rowId}, ${fields}, ${deleted}, ${seq})`),
      );
    }
    const invalid = { cause: { code: "23514" } };
    await expect(
      withNamespace(db, HOME, (tx) => tx.insert(clock).values({ namespaceId: HOME, seq: -1 })),
    ).rejects.toMatchObject(invalid);
    await expect(insert("{}", false, 0)).rejects.toMatchObject(invalid);
    await expect(insert("{}", false, 1, "")).rejects.toMatchObject(invalid);
    await expect(insert('{"text":"milk"}', true)).rejects.toMatchObject(invalid);
    for (const fields of [
      "[]",
      "null",
      '{"count":1}',
      '{"text":[]}',
      '{"text":["milk"]}',
      '{"source":{}}',
      '{"__proto__":null}',
    ]) {
      await expect(insert(fields), fields).rejects.toMatchObject(invalid);
    }
    await insert('{"text":"milk","checked":false,"source:a":null}');
    await expect(insert("{}", false, 1, "pantry")).rejects.toMatchObject({
      cause: { code: "23505", constraint: "household_sync_rows_namespace_seq" },
    });
  });

  test("rerunning migrations preserves operation IDs, clocks, rows and the original creation time", async () => {
    const { db, migratorUrl } = await freshDatabase();
    const request = { cursor: 0, ops: [milk] };
    const first = await sync(db, HOME, request);
    const [original] = await withNamespace(db, HOME, (tx) => tx.select().from(rows));
    expect(original?.createdAt).toBeInstanceOf(Date);
    await migrate(migratorUrl);
    expect(await sync(db, HOME, request)).toEqual(first);
    const tick = { ...milk, opId: randomUUID(), fields: { checked: true } };
    await withHouseholdSync(db, HOME, async (tx, locked) => {
      expect(locked.cursor).toBe(1);
      await locked.apply(tick);
      expect(await tx.select().from(rows)).toEqual([
        { ...original, fields: { text: "milk", "source:a": null, checked: true }, seq: 2 },
      ]);
    });
    expect(await sync(db, HOME, { cursor: 2, ops: [] })).toEqual({ cursor: 2, rows: [] });
  });

  test("rejects a malformed or future cursor before accepting any edits", async () => {
    const { db } = await freshDatabase();
    for (const cursor of [-1, 0.5, 1, Number.NaN]) {
      await expect(sync(db, HOME, { cursor, ops: [milk] })).rejects.toThrow(RangeError);
    }
    expect(await sync(db, HOME, { cursor: 0, ops: [] })).toEqual({ cursor: 0, rows: [] });
  });

  test("overflow rolls back the entire batch including operation IDs, and the last valid cursor still works", async () => {
    const { db } = await freshDatabase();
    const maximum = 2_147_483_647;
    const cursor = maximum - 1;
    await withNamespace(db, HOME, (tx) => tx.insert(clock).values({ namespaceId: HOME, seq: cursor }));
    const second = { ...milk, opId: randomUUID(), rowId: randomUUID() };
    await expect(sync(db, HOME, { cursor, ops: [milk, second] })).rejects.toMatchObject({ cause: { code: "22003" } });
    expect(await sync(db, HOME, { cursor, ops: [] })).toEqual({ cursor, rows: [] });
    expect(await withNamespace(db, HOME, (tx) => tx.select().from(ops))).toEqual([]);
    expect(await sync(db, HOME, { cursor, ops: [milk] })).toEqual({
      cursor: maximum,
      rows: [{ rowId: milk.rowId, kind: "grocery", deleted: false, fields: { text: "milk", "source:a": null } }],
    });
    expect(await sync(db, HOME, { cursor: maximum, ops: [milk] })).toEqual({ cursor: maximum, rows: [] });
  });
});
