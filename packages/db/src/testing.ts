// Postgres for tests, without Docker: a packaged Postgres server (embedded-postgres) in a temporary directory.
// Start one per test file in `beforeAll`, take a fresh database per test that writes, and stop it in `afterAll`.
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import EmbeddedPostgres from "embedded-postgres";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Client, Pool } from "pg";
import { migrate } from "./migrate.ts";
import { bootstrapRoles, ROLES } from "./roles.ts";

const TEMPLATE = "hon_template";

export interface TestDatabase {
  /** Drizzle logged in as the app role, subject to row-level security. */
  readonly db: NodePgDatabase;
  /** A pool logged in as the app role. */
  readonly app: Pool;
  /** A pool logged in as the migrator, which owns the schema. */
  readonly migrator: Pool;
  /** The migrator's connection string, for the worker. */
  readonly migratorUrl: string;
}

export interface TestServer {
  /** A new, empty database. Migration tests can start from a blank schema. `stop()` closes its pools. */
  freshDatabase(options?: { migrated?: boolean }): Promise<TestDatabase>;
  stop(): Promise<void>;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address !== null && typeof address === "object") resolve(address.port);
        else reject(new Error("no free port"));
      });
    });
  });
}

class TestPostgres extends EmbeddedPostgres {
  private startFailed = false;

  async startOnFreePort(): Promise<number> {
    await this.initialise();
    // Pick the port after initdb. Another worker can still claim it before Postgres binds.
    for (let attempt = 1; ; attempt++) {
      const port = await freePort();
      this.options.port = port;
      let output = "";
      this.options.onLog = (message) => {
        output += message;
      };
      this.startFailed = false;
      try {
        await this.start();
        return port;
      } catch (error) {
        this.startFailed = true;
        if (attempt === 1 && output.includes("Address already in use")) continue;
        if (error instanceof Error) throw error;
        const diagnostic = output.trim().replaceAll(this.options.password, "[redacted]");
        throw new Error(`Postgres failed to start on port ${port}: ${diagnostic}`, { cause: error });
      } finally {
        this.options.onLog = () => undefined;
      }
    }
  }

  // embedded-postgres rejects start() on child close. Its exit hook calls stop() on every instance,
  // which would wait forever for another exit event from the dead child.
  override async stop(): Promise<void> {
    if (!this.startFailed) await super.stop();
  }
}

/** Starts a throwaway Postgres server with the roles created and a migrated template database. */
export async function startTestServer(): Promise<TestServer> {
  const directory = await mkdtemp(join(tmpdir(), "hon-pg-"));
  const password = randomBytes(12).toString("hex");
  const server = new TestPostgres({
    databaseDir: join(directory, "data"),
    user: "postgres",
    password,
    persistent: false,
    // Like fsync=off below, skip flushing a disposable cluster that is never recovered after a crash.
    initdbFlags: ["--encoding=UTF8", "--locale=C", "--no-sync"],
    postgresFlags: ["-c", "fsync=off", "-c", "listen_addresses=127.0.0.1"],
    onLog: () => undefined,
    onError: () => undefined,
  });
  let port: number;
  try {
    port = await server.startOnFreePort();
  } catch (error) {
    // Never drain the port that failed to bind. It may belong to another process.
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  const url = (user: string, database: string) => `postgres://${user}:${password}@127.0.0.1:${port}/${database}`;
  const pools: Pool[] = [];

  async function asAdmin(work: (client: Client) => Promise<unknown>): Promise<void> {
    const client = new Client({ connectionString: url("postgres", "postgres") });
    await client.connect();
    try {
      await work(client);
    } finally {
      await client.end();
    }
  }

  // A pool's end() (ours, or graphile-worker's own) resolves before its clients have disconnected, and stopping
  // the server terminates the stragglers, which throws in whichever test is running. Wait up to 2 s for them.
  async function drain(admin: Client): Promise<void> {
    const others = `select 1 from pg_stat_activity where backend_type = 'client backend' and pid <> pg_backend_pid()`;
    for (let tries = 0; tries < 100 && (await admin.query(others)).rowCount; tries++) await sleep(20);
  }

  async function stop(): Promise<void> {
    await Promise.all(pools.splice(0).map((pool) => pool.end()));
    await asAdmin(drain).catch(() => undefined);
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  }

  try {
    await asAdmin(async (admin) => {
      await bootstrapRoles(admin, { app: password, migrator: password });
      await admin.query(`create database ${TEMPLATE} owner ${ROLES.migrator}`);
    });
    await migrate(url(ROLES.migrator, TEMPLATE));
  } catch (error) {
    await stop().catch(() => undefined);
    throw error;
  }

  return {
    async freshDatabase({ migrated = true } = {}) {
      const template = migrated ? TEMPLATE : "template0";
      const name = `test_${randomBytes(8).toString("hex")}`;
      await asAdmin((admin) => admin.query(`create database ${name} template ${template} owner ${ROLES.migrator}`));
      const app = new Pool({ connectionString: url(ROLES.app, name) });
      const migrator = new Pool({ connectionString: url(ROLES.migrator, name) });
      // end() resolves before idle clients disconnect, so stopping the server can terminate one mid-goodbye,
      // which the pool re-emits as an 'error' event.
      for (const pool of [app, migrator]) pool.on("error", () => undefined);
      pools.push(app, migrator);
      return { db: drizzle({ client: app }), app, migrator, migratorUrl: url(ROLES.migrator, name) };
    },
    stop,
  };
}
