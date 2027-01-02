import { syncScopeSchema } from "@honestonions/household-sync/grocery";
import { parseStrictJson } from "@honestonions/recipe-schema";
import { authenticateAsync } from "expo-local-authentication";
import * as SecureStore from "expo-secure-store";
import { openDatabaseSync, type SQLiteDatabase } from "expo-sqlite";
import { z } from "zod";
import { groceryExchange, type GroceryTransport } from "./grocery-exchange.ts";
import { Library, type Device, type Scope } from "./library.ts";
import { recipeFetch, type RecipeTransport } from "./recipe-fetch.ts";
import { sqliteDevice } from "./sqlite.ts";

type Endpoint = RecipeTransport | GroceryTransport;
export type SessionTransport = (...request: Parameters<Endpoint>) => ReturnType<Endpoint>;

/** The app's trusted auth layer must verify the login and household online on each call. */
export type VerifyOnline = (serverKey: string) => Promise<{ serverKey: string; scope: Scope; send: SessionTransport }>;

// A failed setup returns no store to retry close(), so retain that connection here.
const openFiles = new Map<string, "open" | SQLiteDatabase>();
const pendingRevocations = new Set<string>();
// The two APIs use the same identity. Normalize the household UUID before
// selecting a cache so alternate spellings don't split an offline queue.
const identity = syncScopeSchema();
const grant = z.strictObject({ serverKey: z.string(), scope: identity, marker: z.string().regex(/^[0-9A-F]{32}$/) });
const secureOptions = {
  keychainService: "org.honestonions.offline",
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

// Both stores must agree. A leftover keychain record after a failed wipe or
// reinstall cannot unlock a cache without its matching, per-sign-in marker.
function offlineAccess(serverKey: string, db: SQLiteDatabase, cache: Device["cache"]) {
  const key = `honest-onions.offline.${serverKey}`;
  // Recipe keys start with "[" and grocery keys with "groceries:".
  const markerKey = "offline-access";

  function write(value: string) {
    SecureStore.setItem(key, value, secureOptions);
    if (SecureStore.getItem(key, secureOptions) !== value) throw new Error("Could not save offline access");
  }

  function revoke() {
    pendingRevocations.add(key);
    const failures: unknown[] = [];
    try {
      cache.delete(markerKey);
    } catch (error) {
      failures.push(error);
    }
    try {
      // SecureStore deletion is async. Overwrite synchronously so an old
      // sign-out can never delete a newer sign-in after close and reopen.
      write("");
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) throw new AggregateError(failures, "Could not clear offline access. Retry sign-out.");
    pendingRevocations.delete(key);
  }

  function remember(scope: Scope) {
    const row = db.getFirstSync<{ marker: string }>("SELECT hex(randomblob(16)) AS marker");
    const saved = grant.parse({ serverKey, scope, marker: row?.marker });
    write(JSON.stringify(saved));
    cache.set(markerKey, saved.marker);
  }

  function recall() {
    if (!pendingRevocations.has(key)) {
      const raw = SecureStore.getItem(key, secureOptions);
      if (raw) {
        const saved = grant.parse(parseStrictJson(raw));
        if (saved.serverKey === serverKey && cache.get(markerKey) === saved.marker) return saved.scope;
      }
    }
    throw new Error("Sign in online to enable offline access");
  }

  return { revoke, remember, recall };
}

/** Opt into one persistent Expo database per server. Keep this handle across sign-ins. */
export function openExpoStore(serverKey: string, verifyOnline: VerifyOnline) {
  if (typeof serverKey !== "string" || !/^[a-z0-9-]{1,64}$/.test(serverKey)) throw new Error("Invalid server key");
  const file = `honest-onions-${serverKey}.sqlite`;
  const previous = openFiles.get(file);
  if (previous === "open") throw new Error("Store already open");
  if (previous) {
    previous.closeSync();
    openFiles.delete(file);
  }

  const db = openDatabaseSync(file, { useNewConnection: true });
  let device: Device;
  try {
    device = sqliteDevice(db);
  } catch (error) {
    try {
      db.closeSync();
    } catch (closeError) {
      openFiles.set(file, db);
      throw new AggregateError([error, closeError], "Store setup and cleanup failed", { cause: closeError });
    }
    throw error;
  }
  openFiles.set(file, "open");
  const access = offlineAccess(serverKey, db, device.cache);
  device.revokeOfflineAccess = access.revoke;
  let state: "open" | "closing" | "closed" = "open";
  let current: Library | undefined;
  let attempt = 0;

  function beginAuthentication() {
    if (state !== "open") throw new Error("Store closed");
    delete device.active;
    current = undefined;
    const ticket = ++attempt;
    return () => {
      if (ticket !== attempt) throw new Error("Session request cancelled");
    };
  }

  function session(scope: Scope, transport?: SessionTransport) {
    const send = transport ?? (() => Promise.reject(new Error("Sign in online to sync")));
    const library = new Library(device, scope, recipeFetch(send));
    current = library;
    const exchange = groceryExchange(send);
    return { library, canSync: transport !== undefined, syncGroceries: () => library.groceries.sync(exchange) };
  }

  return {
    async signIn() {
      const requireCurrent = beginAuthentication();
      // Even a failed switch must revoke the previous reader and its restart permission.
      access.revoke();
      const verified = await verifyOnline(serverKey);
      requireCurrent();
      if (verified.serverKey !== serverKey || typeof verified.send !== "function") throw new Error("Invalid session");
      const scope = identity.parse(verified.scope);
      try {
        access.remember(scope);
        return session(scope, verified.send);
      } catch (error) {
        delete device.active;
        access.revoke();
        throw error;
      }
    },

    /** Reopen only the last verified scope. No transport credentials survive a restart. */
    async unlock() {
      const requireCurrent = beginAuthentication();
      const result = await authenticateAsync({ promptMessage: "Unlock Honest Onions", disableDeviceFallback: false });
      requireCurrent();
      // Require the literal success flag at the native bridge.
      const success: unknown = result.success;
      if (success !== true) throw new Error("Device unlock required");
      return session(access.recall());
    },

    /** Also cancel a pending sign-in or device prompt while no library is open. */
    logout() {
      if (state !== "open") throw new Error("Store closed");
      attempt++;
      if (current) current.logout();
      else access.revoke();
    },

    /** Stop all access without signing out or discarding any saved data. */
    close() {
      if (state === "closed") return;
      state = "closing";
      attempt++;
      delete device.active;
      current = undefined;
      db.closeSync();
      openFiles.delete(file);
      state = "closed";
    },
  };
}
