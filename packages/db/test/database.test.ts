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
