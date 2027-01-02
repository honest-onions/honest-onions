# Mobile recipe library and groceries

Run the synthetic Expo demo with `pnpm --filter @honestonions/mobile start`. It simulates one device and a [server](src/fakes.ts) in memory. Closing or reloading the app discards both, including any pending edits. The connectivity buttons affect only the simulation.

## Try offline groceries

1. Choose **Alex · Home**, then **Go offline**. Tap **Add Milk** and **Add Rice**. Check the milk and delete the rice. The four pending edits include the deletion.
2. Tap **Restart offline** to reconstruct the recipe reader and grocery list from the same disposable cache. The milk stays checked. Switch to **Sam · Garden** and back to see that the queue belongs to the original account and household.
3. Choose **Go online**, then **Sync groceries**. Only this button sends queued edits and pulls changes. **Refresh recipes** leaves groceries alone.
4. Sign out, choose the same account again and tap **Sync groceries** to retrieve the checked milk. If you sign out with pending edits, the screen hides the list and explains how to return and sync.

Each add gets a new row. Checking an item changes only its checked field. The demo server keeps a separate cursor, operation IDs and rows per account and household. It uses the shared merge rules, including delete markers, with synthetic IDs that last only for this demo. It makes no API requests and models neither authentication nor sharing across physical devices.

## Review grocery changes

Tap **Add Milk** twice. The hint identifies unchecked items with exactly the same nonblank text by their current list numbers. Check or delete one and the hint goes away. You can keep both. The text alone cannot tell us whether two entries are for the same Product.

The [screen tests](test/demo.test.ts) also simulate a lost reply and changes on another device before retry. After saving a reply, the list reports how many items you edited were deleted and points to any surviving items where a field you sent now has a different value. Add a deleted item again if you need it, or review the numbered item before changing it. The notices omit deleted labels, previous values and sync identifiers.

If you check an item during sync and the reply deletes it, the deletion notice appears immediately. Your check stays queued for the next sync. It cannot restore the item or cause another warning for the same deletion.

For surviving items, only the last value sent for each field counts. A checkmark and a rename can both survive without a warning. The reply cannot reveal intermediate changes, who made them or a remote edit overwritten by your own. A newer local change to the same field supersedes its warning, and deleting the item clears its warning. The next sync replaces these notices when it saves its first reply. Later replies in that sync update the notices for all saved edits. They stay out of storage and disappear on restart, account or household switch, or sign-out.

## Opting into native storage

The optional iOS and Android [Expo store](src/expo-store.native.ts) uses SQLite, SecureStore and the system unlock prompt. **Use synthetic data only.** The demo never imports this module. There is no production sign-in provider.

Choose a stable local key for each server, using 1–64 lowercase ASCII letters, digits or hyphens. Never reuse it for another server. The key selects both a SecureStore entry and `honest-onions-<key>.sqlite` in Expo's default database directory. Keep one open store per file across all sign-ins. The module rejects duplicate opens in one JavaScript runtime. Other runtimes and direct database connections must leave that file alone.

Use [`verifySession`](src/verify-online.ts) to build the store's `VerifyOnline` function from an existing authenticated session. The trusted caller binds the key to a single server and provides a `SignedInTransport`. It must send the supplied relative paths to that server with the current session, bypass caches for verification, refuse redirects and return the original HTTP response. Keep credentials outside the store.

Each `signIn()` makes one [`GET /api/v1/sync/scope`](../../docs/sync-protocol.md#get-apiv1syncscope). The API returns just the signed-in user ID and current household UUID together. A different server key, missing session, missing membership, cacheable response or invalid JSON fails verification. A remembered ID or account picker cannot establish a login. The same transport sends both kinds of sync, each carrying the verified IDs.

```ts
import { openExpoStore } from "./src/expo-store.native.ts";
import { verifySession } from "./src/verify-online.ts";

const verifyOnline = verifySession("integration", authorizedRequest);
const store = openExpoStore("integration", verifyOnline);
const online = await store.signIn();
const refreshed = await online.library.refresh();
const synced = await online.syncGroceries();
store.close();

// After restart, the device prompt can reopen only the last verified scope.
const restarted = openExpoStore("integration", verifyOnline);
const offline = await restarted.unlock();
const heads = offline.library.refs;
const items = offline.library.groceries.items;
```

- Call `signIn()` as soon as the login changes, including during verification. It revokes the previous reader, list and offline permission before verifying, even if the switch fails. The store lowercases the household UUID for both caches. Already sent requests may still reach the server. Late replies and superseded authentication attempts cannot publish results.
- `unlock()` requires a fresh, successful system authentication, with the device credential available as a fallback where supported. Cancellation, unavailable authentication, and missing or invalid saved permission leave the store locked. Try the prompt again or sign in online. Offline edits stay queued. The session's refresh and sync return `false` without a network request. Use a fresh `signIn()` to reconnect.
- `close()` revokes live access and releases SQLite while keeping saved permission and data. If closing throws, access stays revoked. Retry `close()` before reopening the file. If setup and cleanup both fail before you receive a store, `openExpoStore()` reports both errors. The next open for that key retries cleanup before creating another connection.

### Reading recipes and shopping with a verified session

A host app can give the [grocery panel](src/grocery-panel.tsx) and [recipe reader](src/recipe-reader.tsx) the same session from `store.signIn()` or `store.unlock()`. Supply a fresh UUID for each grocery row and edit. The demo shares these controls and supplies preset items and a disposable server.

```tsx
<ScrollView>
  <GroceryPanel session={session} nextId={newUuid} />
  <RecipeReader session={session} />
</ScrollView>
```

The host owns sign-in, device unlock and sign-out. Remove both components as soon as authentication changes or access ends. Pass a fresh session after verifying the account and household again.

Tap **Refresh recipes** after signing in online. A successful refresh returns to the recipe list. A failed refresh leaves the last complete library and open recipe in place. After a device unlock, you can browse the saved recipes offline. Open a pinned recipe to see the exact Version its parent uses. Tap **Back** to return to that parent. Signing in again resets navigation and enables refresh.

The panel can add a typed item, check it or delete it while offline. A device-unlocked session disables **Sync groceries**. Sign in online and tap that button to exchange queued edits. The input clears after a successful add. Only saved edits survive restart.

### Sign-out and recovery

Call `store.logout()` on sign-out or confirmed loss of access, including during verification or an unlock prompt. Do this before closing the store, or reopen it to sign out while locked. Handle server sign-out separately. An offline device cannot learn of remote revocation until it reconnects. A failed sync alone leaves the local session available.

Both `store.logout()` and the current `library.logout()` revoke offline permission before attempting to erase that scope's snapshots. Unsent grocery edits cause an error and stay on disk. Sign in online to the original account and household, sync them and sign out again. While locked, `store.logout()` clears permission without opening any scope or deleting its snapshots.

SecureStore holds only the server key, user ID, household UUID and a random marker for that sign-in. The iOS entry uses `WHEN_UNLOCKED_THIS_DEVICE_ONLY`. SQLite must contain the same marker for unlock to work. Sign-out removes the marker and synchronously overwrites the SecureStore entry with an empty value. If either write fails, report the error and retry sign-out. A single successful wipe prevents offline access across restarts. If **both** writes fail, this runtime blocks unlock even after closing the store, but a process restart could restore the old permission. Do not report successful sign-out until revocation succeeds.

### Native limits

Anyone who can satisfy the device prompt can reopen the last signed-in scope for that server. This prototype runs synchronous storage operations on the JavaScript thread. SQLite snapshots and their scope keys remain **unencrypted**, and deleting rows offers no secure erasure. Before any private use, configure native permissions including the iOS Face ID usage message, review Android backup exclusions for SecureStore and protect the database and backups. Test unlock, sign-out failures, restart recovery and performance on physical devices.

## Opting into SQLite

The following lower-level adapters rely on their caller for access control. For a local integration test, pass a dedicated synchronous SQLite connection to [`sqliteDevice`](src/sqlite.ts). The caller opens and closes the database. Reuse one device across all sign-ins for a given file so switching accounts invalidates previous readers and in-flight requests.

```ts
const device = sqliteDevice(connection);
const library = new Library(device, scope, transport);
```

The connection must bind positional parameters, return `null` on a missing row, and report affected row counts. Keep it in autocommit mode. A single upsert saves the validated refs and reachable Versions for one account and household. [Library](src/library.ts) revalidates the snapshot on open. A failed refresh keeps the previous snapshot available. Database setup and read errors propagate to the caller.

The reader validates every [sync](../../docs/sync-protocol.md) page, including temporary `draft/` heads awaiting review. It saves ordinary recipe heads and all Versions reachable through their parents and Locks. Older snapshots get the same filtering in memory when opened offline. The next successful refresh replaces the stored snapshot. A pending draft may be downloaded again because the device omits draft-only Versions from `have` between refreshes.

## Opting into the recipe API

Pass an authorized transport to [`recipeFetch`](src/recipe-fetch.ts). The caller chooses the server and supplies the session. Keep each SQLite file dedicated to one server. Use the signed-in user ID and household UUID as the cache scope.

```ts
const library = new Library(device, { account: userId, household: householdId }, recipeFetch(authorizedRequest));
const refreshed = await library.refresh();
```

The transport receives the relative path `/api/v1/sync/fetch` and a POST request with JSON headers and a serialized body. Return the HTTP status and a `text()` method that reads the original response. Every page carries the scope and the tips of the history already held. A changed login, changed household or older server that rejects the scope stops the refresh. The adapter never sends a push or retries without a scope.

On failure, `refresh()` returns `false` and the last complete snapshot remains available to that local reader. Open a new `Library` on the same device when the account or household changes, and call `logout()` on sign-out. Server access checks apply on refresh. They cannot revoke an offline copy. After a restart, construct the library with the original scope and call `open(ref.target)` on any saved ref without making a request. Call `refresh()` again to retry.

The [integration tests](../web/test/recipe-sync.test.ts) use synthetic accounts, the in-process API, temporary Postgres and SQLite. They reopen saved recipes, parents and exact locked children offline, and switch accounts between pages before retrying.

## Opting into the grocery API

Pass an authorized transport to [`groceryExchange`](src/grocery-exchange.ts). It receives the relative path `/api/v1/grocery/sync` and a POST request with JSON headers and a serialized body. The caller chooses the server and provides the session. The transport returns the response status and a `text()` method. The demo still uses its in-memory server.

```ts
const exchange = groceryExchange(authorizedRequest);
const synced = await library.groceries.sync(exchange);
```

Open the library with the original user ID and household UUID. Each request carries both IDs. The adapter uses the [same schemas as the API](../../packages/household-sync/src/grocery.ts) to validate each outgoing batch and reply. Use fresh UUIDs for rows and edits. Add manual items with text, send only the checked flag for a tick, and omit fields on a delete.

The [API](../../docs/research/household-sync.md#authenticated-grocery-exchange) only allows renaming manual items. Pulled rows omit Product links, so the device cannot infer which items allow a rename. The demo offers no rename control. An unsupported rename blocks its entire batch. The queue keeps the edits for review.

When a sync fails, `library.groceries.syncFailure` reports `rejected` for an invalid or refused batch (413 or 422), `access` for a session or membership problem (401 or 404), or `unavailable` for a transport, reply or storage failure. This session-only status carries no items or server messages.

### Review a refused rename

If the API identifies a text-only rename of a previously confirmed item, the screen shows the pending edit number and the current item number when visible. **Discard refused rename** removes only that edit on this device. All other changes stay queued, including checkmarks on the same item. Tap **Sync groceries** to send them. You can also leave the rename queued. The [screen test](test/demo.test.ts) supplies a synthetic refusal because the demo server accepts renames.

The action is available through `library.groceries.rejectedRename`. Its `discard()` method returns `true` after saving the shorter queue. A failed save throws and leaves the action available for retry. Starting another sync, changing account or household, or signing out invalidates the action. A stale action returns `false`. After a restart, sync again for a fresh review. The adapter binds the refusal to the scope and request objects it received, so wrappers around the exchange must forward both unchanged.

An ambiguous reply, a new item, or an edit that combines a rename with a checkmark offers no discard action. Keep those edits for review.

## Offline grocery tests

The [screen tests](test/demo.test.ts) exercise the Expo controls and their accessibility props using stand-ins for React Native components. The [integration tests](test/groceries.test.ts) exercise the same [grocery list](src/groceries.ts) with SQLite and the household prototype on temporary Postgres. The [exchange tests](test/grocery-exchange.test.ts) cover request size, response checks and interruptions. The device imports the client merge rules and the shared validators.

- `edit(op)` accepts a grocery put or delete with a row UUID and a fresh operation UUID. A put supplies only changed fields. An edit becomes visible in `items` after the cache write succeeds. A failed edit throws.
- `queued` counts unsent or unacknowledged edits. The cache keeps confirmed rows, delete markers, the cursor and the ordered queue in a separate row per account and household. A damaged queue raises an error on access and stays on disk.
- `conflicts` gives the count of newly deleted items affected by sent or pending edits and the row IDs of overwritten items for the current session. A failed batch publishes no new conflicts. Notices from earlier saved batches remain visible.
- `await library.groceries.sync(exchange)` sends the queue as it stood at the start of the call, in order. An empty queue still pulls once. Each request carries at most 256 operations and 1 MiB of UTF-8 JSON including the scope and cursor. The list checks and saves each reply before sending the next batch. Edits made during the call wait for the next sync.
- A sync returns `true` after saving all those replies. A failed exchange or write returns `false` and stops. Retry from the last saved cursor with the remaining operation IDs, even after restarting. A concurrent call or revoked session also returns `false`.

Switching accounts revokes the previous reader and list. Sign-out revokes both immediately and attempts to delete the saved data for that scope. If edits are pending, `library.logout()` throws and retains the grocery replica. Reopen the same account and household to sync before signing out again. Report storage failures and retry deletion when the store is available. Deletion removes logical rows and provides no secure erasure guarantee.

Run `pnpm exec vitest run apps/mobile apps/web/test/household-sync.test.ts --maxWorkers=1` with Node 24. The [native store tests](test/expo-store.test.ts) substitute Node SQLite, an in-memory SecureStore and a simulated device prompt for the Expo modules. The [verification tests](test/verify-online.test.ts) cover invalid and interrupted replies. The [four-device tests](../web/test/household-sync.test.ts) run the same store and verifier against the in-process API with synthetic Better Auth sessions and temporary Postgres. They cover account changes, sign-out and late replies without running on a phone.
