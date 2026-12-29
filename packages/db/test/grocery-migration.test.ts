import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { beforeAll, expect, test } from "vitest";
import { schema, withNamespace } from "../src/index.ts";
import { startTestServer, type TestDatabase, type TestServer } from "../src/testing.ts";

const HOME = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const ITEM = "00000000-0000-4000-8000-000000000003";
const migrations = readMigrationFiles({ migrationsFolder: fileURLToPath(new URL("../migrations", import.meta.url)) });
const previous = migrations
  .slice(0, 21)
  .flatMap((m) => m.sql)
  .join("\n");
const upgrade = migrations[21]!.sql.join("\n");

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
  return () => server.stop();
}, 60_000);

async function legacyDatabase() {
  const database = await server.freshDatabase({ migrated: false });
  await database.migrator.query(previous);
  return database;
}

function insert(namespaceId: string, source: unknown[] = []) {
  return sql`insert into grocery_items (namespace_id, id, text, source)
    values (${namespaceId}, ${ITEM}, 'rice', ${JSON.stringify(source)})`;
}

async function save(database: TestDatabase, id: string, source?: unknown[]) {
  await withNamespace(database.db, id, async (tx) => {
    await tx.insert(schema.namespace).values({ id, kind: "household" });
    await tx.execute(insert(id, source));
  });
}

test("0021 waits for an old writer before scanning namespaces and closes the old read and write paths", async () => {
  const { db, migrator } = await legacyDatabase();
  const { pending } = await withNamespace(db, HOME, async (tx) => {
    // Neither the namespace nor its item is visible to the migrator yet.
    await tx.insert(schema.namespace).values({ id: HOME, kind: "household" });
    await tx.execute(insert(HOME));
    const pending = migrator.query(upgrade);
    const waiting = sql`select 1 from pg_locks where not granted and relation = 'grocery_items'::regclass
      and mode = 'AccessExclusiveLock' and pg_backend_pid() = any(pg_blocking_pids(pid))`;
    await expect.poll(async () => (await tx.execute(waiting)).rowCount, { timeout: 5_000 }).toBe(1);
    return { pending };
  });
  await pending;
  const rows = await withNamespace(db, HOME, (tx) => tx.select().from(schema.householdSyncRows));
  expect(rows).toMatchObject([{ rowId: ITEM, seq: 1, fields: { text: "rice" } }]);
  for (const query of [sql`select * from grocery_items`, insert(HOME)]) {
    await expect(withNamespace(db, HOME, (tx) => tx.execute(query))).rejects.toMatchObject({
      cause: { code: "42P01" },
    });
  }
});

test("0021 waits for a sync writer before assigning sequence numbers", async () => {
  const database = await legacyDatabase();
  await save(database, HOME);
  const { db, migrator } = database;
  await withNamespace(db, HOME, (tx) => tx.insert(schema.householdSyncClock).values({ namespaceId: HOME }));
  const { pending } = await withNamespace(db, HOME, async (tx) => {
    await tx.select().from(schema.householdSyncClock).for("update");
    const pending = migrator.query(upgrade);
    const waiting = sql`select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))`;
    await expect.poll(async () => (await tx.execute(waiting)).rowCount, { timeout: 5_000 }).toBe(1);
    await tx.insert(schema.householdSyncRows).values({
      namespaceId: HOME,
      kind: "pantry",
      rowId: ITEM,
      fields: { amount: "2 kg" },
      deleted: false,
      seq: 1,
    });
    await tx.update(schema.householdSyncClock).set({ seq: 1 });
    return { pending };
  });
  await pending;
  await withNamespace(db, HOME, async (tx) => {
    const rows = schema.householdSyncRows;
    expect(await tx.select().from(rows).orderBy(rows.seq)).toMatchObject([
      { kind: "pantry", seq: 1 },
      { kind: "grocery", seq: 2 },
    ]);
    expect(await tx.select().from(schema.householdSyncClock)).toEqual([{ namespaceId: HOME, seq: 2 }]);
  });
});

test("0021 can retry a lock timeout and preserves the caller's transaction settings", async () => {
  const database = await legacyDatabase();
  await save(database, HOME);
  const { db, migrator } = database;
  await withNamespace(db, HOME, async (tx) => {
    await tx.execute(sql`select * from grocery_items`);
    await expect(migrator.query(`set local lock_timeout = '100ms'; ${upgrade}`)).rejects.toMatchObject({
      code: "55P03",
    });
  });
  const client = await migrator.connect();
  try {
    await client.query("begin");
    await client.query("select set_config('hon.namespace_id', $1, true)", [OTHER]);
    await client.query(upgrade);
    const current = await client.query(
      "select hon_namespace_id() as tenant, current_setting('lock_timeout') as timeout",
    );
    expect(current.rows).toEqual([{ tenant: OTHER, timeout: "0" }]);
    await client.query("commit");
  } finally {
    client.release();
  }
  expect(await withNamespace(db, HOME, (tx) => tx.select().from(schema.householdSyncRows))).toHaveLength(1);
});

test("0021 refuses a snapshot that could hide recently committed rows", async () => {
  const database = await legacyDatabase();
  const client = await database.migrator.connect();
  try {
    await client.query("begin isolation level repeatable read");
    await client.query("select id from namespace");
    await save(database, HOME);
    await expect(client.query(upgrade)).rejects.toThrow("READ COMMITTED");
  } finally {
    await client.query("rollback");
    client.release();
  }
});

test.each(["bad source", "delete marker", "cursor overflow"])(
  "0021 rolls back every household on %s without exposing row data",
  async (failure) => {
    const database = await legacyDatabase();
    await save(database, HOME);
    const invalid = { ref: "private", version: "saved", params: { count: 3 }, choose: {} };
    await save(database, OTHER, failure === "bad source" ? [invalid] : []);
    const { db, migrator } = database;
    if (failure !== "bad source") {
      await withNamespace(db, OTHER, async (tx) => {
        await tx
          .insert(schema.householdSyncClock)
          .values({ namespaceId: OTHER, seq: failure === "cursor overflow" ? 2_147_483_647 : 1 });
        if (failure === "delete marker") {
          await tx.insert(schema.householdSyncRows).values({
            namespaceId: OTHER,
            kind: "grocery",
            rowId: ITEM,
            fields: {},
            deleted: true,
            seq: 1,
          });
        }
      });
    }
    await expect(migrator.query(upgrade)).rejects.toMatchObject({
      message:
        failure === "bad source"
          ? "Invalid grocery source during migration"
          : "Grocery migration stopped on invalid or conflicting data",
      detail: undefined,
    });
    for (const id of [HOME, OTHER]) {
      const rows = await withNamespace(db, id, (tx) => tx.execute(sql`select id, text from grocery_items`));
      expect(rows.rows).toEqual([{ id: ITEM, text: "rice" }]);
    }
    await withNamespace(db, HOME, async (tx) => {
      expect(await tx.select().from(schema.householdSyncRows)).toEqual([]);
      expect(await tx.select().from(schema.householdSyncClock)).toEqual([]);
    });
  },
);
