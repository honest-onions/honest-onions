import type { Device } from "./library.ts";

/** Inject a dedicated, synchronous SQLite connection. The caller owns its lifetime. */
export interface SnapshotDatabase {
  isInTransactionSync(): boolean;
  getFirstSync(sql: string, ...parameters: string[]): unknown;
  runSync(sql: string, ...parameters: string[]): { changes: number };
}

/** Create once per device. Library owns serialization, scope checks and validation. */
export function sqliteDevice(db: SnapshotDatabase): Device {
  // A surrounding transaction could roll back a snapshot after Library published it.
  function requireAutocommit() {
    if (db.isInTransactionSync()) throw new Error("Library storage requires an idle connection");
  }

  requireAutocommit();
  db.runSync(`CREATE TABLE IF NOT EXISTS recipe_snapshots (
    scope TEXT PRIMARY KEY NOT NULL,
    snapshot TEXT NOT NULL
  ) STRICT`);

  return {
    cache: {
      get(key) {
        requireAutocommit();
        const row = db.getFirstSync("SELECT snapshot FROM recipe_snapshots WHERE scope = ?", key);
        if (row === null) return undefined;
        if (typeof row !== "object" || !("snapshot" in row) || typeof row.snapshot !== "string") {
          throw new Error("Invalid library storage row");
        }
        return row.snapshot;
      },
      set(key, snapshot) {
        requireAutocommit();
        const result = db.runSync(
          `INSERT INTO recipe_snapshots (scope, snapshot) VALUES (?, ?)
           ON CONFLICT(scope) DO UPDATE SET snapshot = excluded.snapshot`,
          key,
          snapshot,
        );
        if (result.changes !== 1) throw new Error("Library snapshot was not saved");
      },
      delete(key) {
        requireAutocommit();
        const result = db.runSync("DELETE FROM recipe_snapshots WHERE scope = ?", key);
        if (result.changes === 0 && this.get(key) !== undefined) throw new Error("Library snapshot was not erased");
      },
    },
  };
}
