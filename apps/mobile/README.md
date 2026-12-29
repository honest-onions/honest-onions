# Mobile recipe library

The Expo demo uses synthetic recipes and disposable storage. Its restart button reconstructs the reader in memory. Run the demo with `pnpm --filter @honestonions/mobile start`.

## Opting into SQLite

For a local integration test, pass a dedicated synchronous SQLite connection to [`sqliteDevice`](src/sqlite.ts). The caller opens and closes the database. Reuse one device across all sign-ins for a given file so switching accounts invalidates previous readers and in-flight requests.

```ts
const device = sqliteDevice(connection);
const library = new Library(device, scope, transport);
```

The connection must bind positional parameters, return `null` on a missing row, and report affected row counts. Keep it in autocommit mode. A single upsert saves the validated refs and reachable Versions for one account and household. [Library](src/library.ts) revalidates the snapshot on open. A failed refresh keeps the previous snapshot available. Database setup and read errors propagate to the caller.

## Offline grocery tests

The [grocery list](src/groceries.ts) is available through `library.groceries` in local tests. The Expo screen still shows only the recipe library. Use synthetic data and the [test exchange](test/groceries.test.ts), which calls the household prototype on temporary Postgres. The device imports only the client merge rules.

- `edit(op)` accepts a grocery put or delete with a row UUID and a fresh operation UUID. A put supplies only changed fields. An edit becomes visible in `items` after the cache write succeeds. A failed edit throws.
- `queued` counts unsent or unacknowledged edits. The cache keeps confirmed rows, delete markers, the cursor and the ordered queue in a separate row per account and household. A damaged queue raises an error on access and stays on disk.
- `await library.groceries.sync(exchange)` sends the current cursor and queue. It returns `true` after saving the reply. Edits made during the request remain queued. A failed exchange or write returns `false` and retains the operation IDs for retry. A concurrent call or revoked session also returns `false`.

Switching accounts revokes the previous reader and list. Sign-out revokes both immediately and attempts to delete the saved data for that scope. If edits are pending, `library.logout()` throws and retains the grocery replica. Reopen the same account and household to sync before signing out again. Report storage failures and retry deletion when the store is available. Deletion removes logical rows and provides no secure erasure guarantee.

Run `pnpm exec vitest run apps/mobile --maxWorkers=1` with Node 24. The tests use Node's built-in SQLite driver and temporary files with synthetic data. Native driver wiring, authentication and handling private data remain outside this demo.
