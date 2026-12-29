# Mobile recipe library and groceries

Run the synthetic Expo demo with `pnpm --filter @honestonions/mobile start`. It simulates one device and a [server](src/fakes.ts) in memory. Closing or reloading the app discards both, including any pending edits. The connectivity buttons affect only the simulation.

## Try offline groceries

1. Choose **Alex · Home**, then **Go offline**. Tap **Add Milk** and **Add Rice**. Check the milk and delete the rice. The four pending edits include the deletion.
2. Tap **Restart offline** to reconstruct the recipe reader and grocery list from the same disposable cache. The milk stays checked. Switch to **Sam · Garden** and back to see that the queue belongs to the original account and household.
3. Choose **Go online**, then **Sync groceries**. Only this button sends queued edits and pulls changes. **Refresh recipes** leaves groceries alone.
4. Sign out, choose the same account again and tap **Sync groceries** to retrieve the checked milk. If you sign out with pending edits, the screen hides the list and explains how to return and sync.

Each add gets a new row. Checking an item changes only its checked field. The demo server keeps a separate cursor, operation IDs and rows per account and household. It uses the shared merge rules, including delete markers, with synthetic IDs that last only for this demo. It makes no API requests and models neither authentication nor sharing across physical devices.

## Opting into SQLite

For a local integration test, pass a dedicated synchronous SQLite connection to [`sqliteDevice`](src/sqlite.ts). The caller opens and closes the database. Reuse one device across all sign-ins for a given file so switching accounts invalidates previous readers and in-flight requests.

```ts
const device = sqliteDevice(connection);
const library = new Library(device, scope, transport);
```

The connection must bind positional parameters, return `null` on a missing row, and report affected row counts. Keep it in autocommit mode. A single upsert saves the validated refs and reachable Versions for one account and household. [Library](src/library.ts) revalidates the snapshot on open. A failed refresh keeps the previous snapshot available. Database setup and read errors propagate to the caller.

The reader validates every [sync](../../docs/sync-protocol.md) page, including temporary `draft/` heads awaiting review. It saves ordinary recipe heads and all Versions reachable through their parents and Locks. Older snapshots get the same filtering in memory when opened offline. The next successful refresh replaces the stored snapshot. A pending draft may be downloaded again because the device omits draft-only Versions from `have` between refreshes.

## Offline grocery tests

The [screen tests](test/demo.test.ts) exercise the Expo controls and their accessibility props using stand-ins for React Native components. The [integration tests](test/groceries.test.ts) exercise the same [grocery list](src/groceries.ts) with SQLite and the household prototype on temporary Postgres. The device imports only the client merge rules.

- `edit(op)` accepts a grocery put or delete with a row UUID and a fresh operation UUID. A put supplies only changed fields. An edit becomes visible in `items` after the cache write succeeds. A failed edit throws.
- `queued` counts unsent or unacknowledged edits. The cache keeps confirmed rows, delete markers, the cursor and the ordered queue in a separate row per account and household. A damaged queue raises an error on access and stays on disk.
- `await library.groceries.sync(exchange)` sends the current cursor and queue. It returns `true` after saving the reply. Edits made during the request remain queued. A failed exchange or write returns `false` and retains the operation IDs for retry. A concurrent call or revoked session also returns `false`.

Switching accounts revokes the previous reader and list. Sign-out revokes both immediately and attempts to delete the saved data for that scope. If edits are pending, `library.logout()` throws and retains the grocery replica. Reopen the same account and household to sync before signing out again. Report storage failures and retry deletion when the store is available. Deletion removes logical rows and provides no secure erasure guarantee.

Run `pnpm exec vitest run apps/mobile --maxWorkers=1` with Node 24. The tests use Node's built-in SQLite driver and temporary files with synthetic data. Native driver wiring, authentication and handling private data remain outside this demo.
