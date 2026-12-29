# Mobile recipe library

The Expo demo uses synthetic recipes and disposable storage. Its restart button reconstructs the reader in memory. Run the demo with `pnpm --filter @honestonions/mobile start`.

## Opting into SQLite

For a local integration test, pass a dedicated synchronous SQLite connection to [`sqliteDevice`](src/sqlite.ts). The caller opens and closes the database. Reuse one device across all sign-ins for a given file so switching accounts invalidates previous readers and in-flight requests.

```ts
const device = sqliteDevice(connection);
const library = new Library(device, scope, transport);
```

The connection must bind positional parameters, return `null` on a missing row, and report affected row counts. Keep it in autocommit mode. A single upsert saves the validated refs and reachable Versions for one account and household. [Library](src/library.ts) revalidates the snapshot on open. A failed refresh keeps the previous snapshot available. Database setup and read errors propagate to the caller.

Logout immediately revokes the reader. If deletion throws, the snapshot may still be on disk. Report the failure and retry `library.logout()` before signing in again. Deletion removes a logical row and provides no secure erasure guarantee.

Run `pnpm exec vitest run apps/mobile --maxWorkers=1` with Node 24. The tests use Node's built-in SQLite driver and temporary files with synthetic data. Native driver wiring, authentication and handling private data remain outside this demo.
