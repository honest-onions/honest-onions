import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { checkConventions, enqueueJob, runDueJobs, tasks, withNamespace } from "../src/index.ts";
import { startTestServer, type TestDatabase, type TestServer } from "../src/testing.ts";

const ONE = "00000000-0000-4000-8000-000000000001";
const TWO = "00000000-0000-4000-8000-000000000002";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(async () => {
  await server.stop();
});

/** A namespaced table as a migration would make one (the schema has none yet). */
async function noteTable(database: TestDatabase): Promise<void> {
  await database.migrator.query(
    `create table note (namespace_id uuid not null, body text not null);
     alter table note enable row level security;
     alter table note force row level security;
     create policy tenant_isolation on note
       using (namespace_id = hon_namespace_id()) with check (namespace_id = hon_namespace_id())`,
  );
}

describe("conventions", () => {
  test("the migrated database conforms", async () => {
    const database = await server.freshDatabase();
    const client = await database.migrator.connect();
    try {
      expect(await checkConventions(client)).toEqual([]);
      await noteTable(database);
      expect(await checkConventions(client)).toEqual([]);
    } finally {
      client.release();
    }
  });

  test("each broken convention is reported", async () => {
    const database = await server.freshDatabase();
    const client = await database.migrator.connect();
    try {
      await client.query(
        `create table bare (namespace_id uuid not null, at timestamp);
         create policy open on bare using (true);
         grant truncate on bare to hon_app`,
      );
      expect(await checkConventions(client)).toEqual([
        "bare: row-level security is not enabled",
        "bare: row-level security is not forced (ALTER TABLE … FORCE ROW LEVEL SECURITY)",
        "bare: policy tenant_isolation is missing",
        "bare: permissive policy open widens tenant_isolation; make it restrictive",
        "bare.at: use timestamptz, not timestamp",
        "bare: hon_app has TRUNCATE",
      ]);
    } finally {
      client.release();
    }
  });
});

describe("withNamespace", () => {
  const count = sql`select count(*)::int as n from note`;

  test("a namespace sees and writes only its own rows", async () => {
    const database = await server.freshDatabase();
    await noteTable(database);
    await withNamespace(database.db, ONE, (tx) => tx.execute(sql`insert into note values (${ONE}, 'mine')`));

    expect((await withNamespace(database.db, ONE, (tx) => tx.execute(count))).rows).toEqual([{ n: 1 }]);
    expect((await withNamespace(database.db, TWO, (tx) => tx.execute(count))).rows).toEqual([{ n: 0 }]);
    expect((await database.db.execute(count)).rows).toEqual([{ n: 0 }]);
    await expect(
      withNamespace(database.db, TWO, (tx) => tx.execute(sql`insert into note values (${ONE}, 'theirs')`)),
    ).rejects.toMatchObject({ cause: { code: "42501" } });
  });
});

describe("0018 upgrades saved Cook timelines", () => {
  const upgrade = readFileSync(new URL("../migrations/0018_task_kinds.sql", import.meta.url), "utf8");

  async function save(database: TestDatabase, namespace: string, tasks: unknown[], cookId = ONE) {
    await database.migrator.query("insert into namespace (id, kind) values ($1, 'household') on conflict do nothing", [
      namespace,
    ]);
    await withNamespace(database.db, namespace, async (tx) => {
      const timeline = { tasks, appendedStorage: true, equipment: { id: "saved" } };
      await tx.execute(sql`insert into cooks (namespace_id, id, ref, version, params, choose, serve_by, mode, kitchen, timeline)
        values (${namespace}, ${cookId}, 'recipe', 'v1', '{}', '{}', now(), 'jit', 'k', ${JSON.stringify(timeline)})`);
      await tx.execute(sql`insert into cook_events (namespace_id, cook_id, type, node, at)
        values (${namespace}, ${cookId}, 'step-done', 'move@stove#2', now())`);
    });
  }

  async function read(database: TestDatabase, namespace: string, cookId = ONE) {
    return withNamespace(
      database.db,
      namespace,
      async (tx) =>
        (
          await tx.execute(
            sql`select timeline, node from cooks join cook_events on cook_id = cooks.id where cooks.id = ${cookId}`,
          )
        ).rows,
    );
  }

  test("keeps each namespace's order, event IDs and private metadata across repeated upgrades", async () => {
    const database = await server.freshDatabase();
    const typed = { node: "walk-17", kind: "move", target: "counter" };
    await save(database, ONE, [
      { node: "batch/mix@soft", polls: [30] },
      { node: "preheat@e-442kf796n5q 2#3", inferred: true },
      { node: "clean@board#2", inferred: true },
      { node: "move@stove#2", inferred: true },
      { node: "wash@sink", inferred: true },
      { node: "batch/mix@soft:enter", inferred: true },
      { node: "batch/mix@soft:exit", inferred: true },
      { node: "batch:demi-glace-beef/season:exit", kind: "storage", phase: "exit" },
      { node: "event-17", kind: "storage", phase: "enter", source: "dough" },
      typed,
    ]);
    await save(database, TWO, [{ node: "mix" }]);
    await save(database, TWO, [], TWO);
    const empty = await read(database, TWO, TWO);
    const client = await database.migrator.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('hon.namespace_id', $1, true)", [TWO]);
      await client.query(upgrade);
      expect((await client.query("select hon_namespace_id() as tenant")).rows).toEqual([{ tenant: TWO }]);
      await client.query(upgrade);
      await client.query("commit");
    } finally {
      client.release();
    }
    expect(await read(database, TWO, TWO)).toEqual(empty);
    expect(await read(database, TWO)).toMatchObject([{ timeline: { tasks: [{ node: "mix", kind: "step" }] } }]);
    expect(await read(database, ONE)).toEqual([
      {
        node: "move@stove#2",
        timeline: {
          appendedStorage: true,
          equipment: { id: "saved" },
          tasks: [
            { node: "batch/mix@soft", polls: [30], kind: "step" },
            { node: "preheat@e-442kf796n5q 2#3", kind: "preheat", target: "e-442kf796n5q 2" },
            { node: "clean@board#2", kind: "clean", target: "board" },
            { node: "move@stove#2", kind: "move", target: "stove" },
            { node: "wash@sink", kind: "wash", target: "sink" },
            { node: "batch/mix@soft:enter", kind: "storage", phase: "enter", source: "batch/mix@soft" },
            { node: "batch/mix@soft:exit", kind: "storage", phase: "exit", source: "batch/mix@soft" },
            {
              node: "batch:demi-glace-beef/season:exit",
              kind: "storage",
              phase: "exit",
              source: "batch:demi-glace-beef/season",
            },
            { node: "event-17", kind: "storage", phase: "enter", source: "dough" },
            typed,
          ],
        },
      },
    ]);
  });

  test.each([
    { node: "unknown@sink", inferred: true },
    { node: "move@#2", inferred: true },
    { node: "opaque", kind: "unknown" },
    { node: "unknown-source", kind: "storage", phase: "exit" },
  ])("rolls back the upgrade on an unrecognized action at $node", async (invalid) => {
    const database = await server.freshDatabase();
    await save(database, ONE, [{ node: "mix" }]);
    await save(database, TWO, [invalid]);
    const one = await read(database, ONE);
    const two = await read(database, TWO);
    await expect(database.migrator.query(upgrade)).rejects.toThrow("Unrecognized Cook task");
    expect(await read(database, ONE)).toEqual(one);
    expect(await read(database, TWO)).toEqual(two);
  });
});

describe("jobs", () => {
  const queued = "select count(*)::int as n from graphile_worker._private_jobs";

  test("the app enqueues a job and the worker runs it", async () => {
    const database = await server.freshDatabase();
    await enqueueJob(database.db, "system.noop", { note: "hello" });
    expect((await database.migrator.query(queued)).rows).toEqual([{ n: 1 }]);

    const seen: unknown[] = [];
    await runDueJobs(database.migratorUrl, {
      ...tasks,
      "system.noop": (payload) => {
        seen.push(payload);
      },
    });
    expect(seen).toEqual([{ note: "hello" }]);
    expect((await database.migrator.query(queued)).rows).toEqual([{ n: 0 }]);
  });

  test("a rolled-back transaction enqueues nothing", async () => {
    const database = await server.freshDatabase();
    await expect(
      database.db.transaction(async (tx) => {
        await enqueueJob(tx, "system.noop");
        throw new Error("undo");
      }),
    ).rejects.toThrow("undo");
    expect((await database.migrator.query(queued)).rows).toEqual([{ n: 0 }]);
  });

  test("a malformed task name is refused", async () => {
    const database = await server.freshDatabase();
    await expect(enqueueJob(database.db, "nodots")).rejects.toThrow();
  });
});
