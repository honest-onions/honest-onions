import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { checkConventions, enqueueJob, runDueJobs, schema, tasks, withNamespace } from "../src/index.ts";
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

  test("nested switches restore each caller's namespace, including an unscoped transaction", async () => {
    const database = await server.freshDatabase();
    await noteTable(database);
    const visible = sql`select hon_namespace_id() as tenant, (select body from note) as body`;
    await database.db.transaction(async (outer) => {
      expect((await outer.execute(visible)).rows).toEqual([{ tenant: null, body: null }]);
      const result = await withNamespace(outer, ONE, async (first) => {
        await first.execute(sql`insert into note values (${ONE}, 'first')`);
        await withNamespace(first, TWO, async (second) => {
          await second.execute(sql`insert into note values (${TWO}, 'second')`);
          const nested = await withNamespace(second, ONE, (inner) => inner.execute(visible));
          expect(nested.rows).toEqual([{ tenant: ONE, body: "first" }]);
          expect((await second.execute(visible)).rows).toEqual([{ tenant: TWO, body: "second" }]);
        });
        return first.execute(visible);
      });
      expect(result.rows).toEqual([{ tenant: ONE, body: "first" }]);
      expect((await outer.execute(visible)).rows).toEqual([{ tenant: null, body: null }]);
    });
    expect((await withNamespace(database.db, TWO, (tx) => tx.execute(visible))).rows).toEqual([
      { tenant: TWO, body: "second" },
    ]);
  });

  test("rolling back a nested switch preserves the tenant and the original error", async () => {
    const database = await server.freshDatabase();
    await noteTable(database);
    const tenant = sql`select hon_namespace_id() as tenant`;
    await withNamespace(database.db, ONE, async (outer) => {
      await expect(
        withNamespace(outer, TWO, async (inner) => {
          await inner.execute(sql`insert into note values (${TWO}, 'discarded')`);
          throw new Error("cancel");
        }),
      ).rejects.toThrow("cancel");
      expect((await outer.execute(tenant)).rows).toEqual([{ tenant: ONE }]);
      await expect(
        withNamespace(outer, TWO, (inner) => inner.execute(sql`insert into note values (${ONE}, 'refused')`)),
      ).rejects.toMatchObject({ cause: { code: "42501" } });
      expect((await outer.execute(tenant)).rows).toEqual([{ tenant: ONE }]);
    });
    expect((await withNamespace(database.db, TWO, (tx) => tx.execute(count))).rows).toEqual([{ n: 0 }]);
  });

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
  const migrations = readMigrationFiles({ migrationsFolder: fileURLToPath(new URL("../migrations", import.meta.url)) });
  const through0017 = migrations
    .slice(0, 18)
    .flatMap((m) => m.sql)
    .join("\n");
  const upgrade = migrations[18]!.sql.join("\n");

  async function legacyDatabase() {
    const database = await server.freshDatabase({ migrated: false });
    await database.migrator.query(through0017);
    return database;
  }

  function legacyInsert(namespace: string, tasks: unknown[], cookId = ONE) {
    const timeline = { tasks, appendedStorage: true, equipment: { id: "saved" } };
    return sql`insert into cooks (namespace_id, id, ref, version, params, choose, serve_by, mode, kitchen, timeline)
      values (${namespace}, ${cookId}, 'recipe', 'v1', '{}', '{}', now(), 'jit', 'k', ${JSON.stringify(timeline)})`;
  }

  async function save(database: TestDatabase, namespace: string, tasks: unknown[], cookId = ONE) {
    await database.migrator.query("insert into namespace (id, kind) values ($1, 'household') on conflict do nothing", [
      namespace,
    ]);
    await withNamespace(database.db, namespace, async (tx) => {
      await tx.execute(legacyInsert(namespace, tasks, cookId));
      await tx.execute(sql`insert into cook_events (namespace_id, cook_id, type, node, at)
        values (${namespace}, ${cookId}, 'step-done', 'move@stove#2', now())`);
    });
  }

  async function read(database: TestDatabase, namespace: string, column: "timeline" | "typed_timeline", cookId = ONE) {
    return withNamespace(
      database.db,
      namespace,
      async (tx) =>
        (
          await tx.execute(
            sql`select ${sql.identifier(column)} as timeline, node from cooks
              join cook_events on cook_id = cooks.id where cooks.id = ${cookId}`,
          )
        ).rows,
    );
  }

  test("keeps each namespace's order, event IDs and private metadata across repeated upgrades", async () => {
    const database = await legacyDatabase();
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
    const empty = await read(database, TWO, "timeline", TWO);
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
    expect(await read(database, TWO, "typed_timeline", TWO)).toEqual(empty);
    expect(await read(database, TWO, "typed_timeline")).toMatchObject([
      { timeline: { tasks: [{ node: "mix", kind: "step" }] } },
    ]);
    expect(await read(database, ONE, "typed_timeline")).toEqual([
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

  test("rejects old timeline reads and inserts after cutover and accepts new Cooks through Drizzle", async () => {
    const database = await legacyDatabase();
    await save(database, ONE, [{ node: "mix" }]);
    await database.migrator.query(upgrade);

    const missingColumn = { cause: { code: "42703" } };
    await expect(read(database, ONE, "timeline")).rejects.toMatchObject(missingColumn);
    await expect(save(database, ONE, [{ node: "late" }], TWO)).rejects.toMatchObject(missingColumn);

    const timeline = { tasks: [{ node: "mix", kind: "step" }] };
    await withNamespace(database.db, ONE, async (tx) => {
      await tx.insert(schema.cooks).values({
        namespaceId: ONE,
        id: TWO,
        ref: "recipe",
        version: "v1",
        params: {},
        choose: {},
        serveBy: new Date(),
        mode: "jit",
        kitchen: "k",
        timeline,
      });
      const rows = await tx
        .select({ id: schema.cooks.id, timeline: schema.cooks.timeline })
        .from(schema.cooks)
        .orderBy(schema.cooks.id);
      expect(rows).toMatchObject([
        { id: ONE, timeline },
        { id: TWO, timeline },
      ]);
    });
  });

  test("waits for an old writer before scanning namespaces and converts its committed Cook", async () => {
    const database = await legacyDatabase();
    const { migrating } = await withNamespace(database.db, ONE, async (tx) => {
      // Neither the namespace nor the Cook is visible to the migrator yet.
      await tx.insert(schema.namespace).values({ id: ONE, kind: "household" });
      await tx.execute(legacyInsert(ONE, [{ node: "move@stove#2", inferred: true }]));
      const migrating = database.migrator.query(upgrade);
      const waiting = sql`select 1 from pg_locks where not granted and relation = 'cooks'::regclass
        and mode = 'AccessExclusiveLock' and pg_backend_pid() = any(pg_blocking_pids(pid))`;
      await expect.poll(async () => (await tx.execute(waiting)).rowCount, { timeout: 5_000 }).toBe(1);
      return { migrating };
    });
    await migrating;
    const rows = await withNamespace(database.db, ONE, (tx) => tx.select().from(schema.cooks));
    expect(rows).toMatchObject([
      { id: ONE, timeline: { tasks: [{ node: "move@stove#2", kind: "move", target: "stove" }] } },
    ]);
  });

  test("can retry after the lock times out behind a legacy reader", async () => {
    const database = await legacyDatabase();
    await save(database, ONE, [{ node: "mix" }]);
    await withNamespace(database.db, ONE, async (tx) => {
      await tx.execute(sql`select timeline from cooks`);
      await expect(database.migrator.query(`set local lock_timeout = '100ms'; ${upgrade}`)).rejects.toMatchObject({
        code: "55P03",
      });
    });
    expect(await read(database, ONE, "timeline")).toMatchObject([{ timeline: { tasks: [{ node: "mix" }] } }]);
    await database.migrator.query(upgrade);
    expect(await read(database, ONE, "typed_timeline")).toMatchObject([
      { timeline: { tasks: [{ node: "mix", kind: "step" }] } },
    ]);
  });

  test("refuses a transaction snapshot that can hide a newly committed Cook", async () => {
    const database = await legacyDatabase();
    const client = await database.migrator.connect();
    try {
      await client.query("begin isolation level repeatable read");
      await client.query("select id from namespace");
      await save(database, ONE, [{ node: "mix" }]);
      await expect(client.query(upgrade)).rejects.toThrow("READ COMMITTED");
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  test.each([
    { node: "unknown@sink", inferred: true },
    { node: "move@#2", inferred: true },
    { node: "opaque", kind: "unknown" },
    { node: "unknown-source", kind: "storage", phase: "exit" },
  ])("rolls back the upgrade on an unrecognized action at $node", async (invalid) => {
    const database = await legacyDatabase();
    await save(database, ONE, [{ node: "mix" }]);
    await save(database, TWO, [invalid]);
    const one = await read(database, ONE, "timeline");
    const two = await read(database, TWO, "timeline");
    await expect(database.migrator.query(upgrade)).rejects.toThrow("Unrecognized Cook task");
    expect(await read(database, ONE, "timeline")).toEqual(one);
    expect(await read(database, TWO, "timeline")).toEqual(two);
  });
});

test("0022–0023 preserve existing CookEvents without enrolling anyone or assigning a recorder", async () => {
  const { db, migrator, app } = await server.freshDatabase({ migrated: false });
  const migrations = readMigrationFiles({ migrationsFolder: fileURLToPath(new URL("../migrations", import.meta.url)) });
  await migrator.query(
    migrations
      .slice(0, 22)
      .flatMap((m) => m.sql)
      .join("\n"),
  );
  await db.insert(schema.namespace).values({ id: ONE, kind: "household" });
  await db.insert(schema.user).values({ id: "alex", name: "Alex", email: "alex@example.com" });
  await db.insert(schema.member).values({ userId: "alex", householdId: ONE, role: "owner" });
  await withNamespace(db, ONE, async (tx) => {
    await tx.insert(schema.household).values({ namespaceId: ONE, name: "Home" });
    await tx.insert(schema.cooks).values({
      namespaceId: ONE,
      id: TWO,
      ref: "recipe",
      version: "v1",
      params: {},
      choose: {},
      serveBy: new Date(),
      mode: "jit",
      kitchen: "k",
      timeline: { tasks: [{ kind: "step", node: "mix" }] },
    });
    await tx.insert(schema.cookEvents).values({
      namespaceId: ONE,
      cookId: TWO,
      type: "step-start",
      node: "mix",
      at: new Date(),
    });
  });
  const history = () => withNamespace(db, ONE, (tx) => tx.execute(sql`select * from cook_events`));
  const before = await history();
  expect(before.rowCount).toBe(1);
  await migrator.query(
    migrations
      .slice(22, 24)
      .flatMap((m) => m.sql)
      .join("\n"),
  );
  expect((await history()).rows).toStrictEqual(before.rows);
  await withNamespace(db, ONE, async (tx) => {
    expect(await tx.select().from(schema.householdTiming)).toEqual([]);
    expect(await tx.select().from(schema.memberTiming)).toEqual([]);
    expect(await tx.select().from(schema.timingAttributions)).toEqual([]);
  });
  const grants = await app.query(`
    select has_function_privilege(current_user, 'public.forget_member_timing()', 'execute') as trigger,
           has_table_privilege(current_user, 'household_timing', 'update') as household,
           has_table_privilege(current_user, 'member_timing', 'update') as member,
           has_table_privilege(current_user, 'timing_attributions', 'update, delete') as attribution
  `);
  expect(grants.rows).toEqual([{ trigger: false, household: false, member: false, attribution: false }]);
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

  test("runDueJobs rejects a failed claim and leaves the job for the next run", async () => {
    const { db, migrator, migratorUrl } = await server.freshDatabase();
    await enqueueJob(db, "system.noop", { i: 1 });
    await migrator.query(`
      create function interrupt_claim() returns trigger language plpgsql as $$
      begin
        raise exception 'claim interrupted';
      end $$;
      create trigger interrupt_claim before update on graphile_worker._private_jobs
        for each row when (old.locked_at is null and new.locked_at is not null) execute function interrupt_claim()
    `);
    const seen: unknown[] = [];
    const run = () =>
      runDueJobs(migratorUrl, {
        "system.noop": (payload) => {
          seen.push(payload);
        },
      });

    await expect(run()).rejects.toMatchObject({ code: "P0001", message: "claim interrupted" });
    expect(seen).toEqual([]);
    const { rows } = await migrator.query(
      "select attempts, locked_at, locked_by, last_error from graphile_worker._private_jobs",
    );
    expect(rows).toEqual([{ attempts: 0, locked_at: null, locked_by: null, last_error: null }]);

    await migrator.query("drop trigger interrupt_claim on graphile_worker._private_jobs");
    await run();
    expect(seen).toEqual([{ i: 1 }]);
    expect((await migrator.query(queued)).rows).toEqual([{ n: 0 }]);
  });

  test("runDueJobs keeps working after a task fails and leaves it unlocked for retry", async () => {
    const { db, migrator, migratorUrl } = await server.freshDatabase();
    for (const i of [1, 2, 3]) await enqueueJob(db, "system.noop", { i });
    const seen: unknown[] = [];
    await runDueJobs(migratorUrl, {
      "system.noop": (payload) => {
        seen.push(payload);
        if (seen.length === 2) throw new Error("retry me");
      },
    });
    expect(seen).toEqual([{ i: 1 }, { i: 2 }, { i: 3 }]);
    const { rows } = await migrator.query(
      "select payload, locked_at, locked_by, last_error from graphile_worker._private_jobs",
    );
    expect(rows).toEqual([{ payload: { i: 2 }, locked_at: null, locked_by: null, last_error: "retry me" }]);
  });

  describe.each(["success", "failure"])("recording task %s", (outcome) => {
    async function setup(release: "commit" | "interrupt") {
      const { db, migrator, migratorUrl } = await server.freshDatabase();
      // Hold up only the first job's final delete or unlock.
      await migrator.query(`
        create function delay_release() returns trigger language plpgsql as $$
        begin
          perform pg_sleep(0.5);
          ${release === "interrupt" ? "raise exception 'release interrupted';" : "return null;"}
        end $$;
        create trigger delay_release after delete or update on graphile_worker._private_jobs
          for each row when (old.locked_at is not null and old.payload->>'i' = '1') execute function delay_release()
      `);
      await enqueueJob(db, "system.noop", { i: 1 });
      const run = () =>
        runDueJobs(migratorUrl, {
          "system.noop": () => {
            if (outcome === "failure") throw new Error("retry me");
          },
        });
      return { db, migrator, run };
    }

    test("runDueJobs waits for the queue to record the outcome", async () => {
      const { migrator, run } = await setup("commit");
      await run();
      const { rows } = await migrator.query(
        "select locked_at, locked_by, last_error from graphile_worker._private_jobs",
      );
      expect(rows).toEqual(outcome === "success" ? [] : [{ locked_at: null, locked_by: null, last_error: "retry me" }]);
    });

    test("runDueJobs rejects when the queue cannot record the outcome", async () => {
      const { run } = await setup("interrupt");
      await expect(run()).rejects.toMatchObject({ code: "P0001", message: "release interrupted" });
    });

    test("a failed queue write leaves later jobs unclaimed", async () => {
      const { db, migrator, run } = await setup("interrupt");
      for (const i of [2, 3]) await enqueueJob(db, "system.noop", { i });
      await expect(run()).rejects.toMatchObject({ code: "P0001", message: "release interrupted" });
      const { rows } = await migrator.query(`
        select payload, attempts, locked_at, locked_by from graphile_worker._private_jobs
        where payload->>'i' <> '1' order by id
      `);
      expect(rows).toEqual([2, 3].map((i) => ({ payload: { i }, attempts: 0, locked_at: null, locked_by: null })));
    });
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
