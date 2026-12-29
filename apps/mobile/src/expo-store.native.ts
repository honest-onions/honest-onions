import { groceryExchangeSchemas } from "@honestonions/household-sync/grocery";
import { openDatabaseSync, type SQLiteDatabase } from "expo-sqlite";
import { groceryExchange, type GroceryTransport } from "./grocery-exchange.ts";
import { Library, type Device, type Scope } from "./library.ts";
import { recipeFetch, type RecipeTransport } from "./recipe-fetch.ts";
import { sqliteDevice } from "./sqlite.ts";

type Endpoint = RecipeTransport | GroceryTransport;
export type SessionTransport = (...request: Parameters<Endpoint>) => ReturnType<Endpoint>;

// A failed setup returns no store to retry close(), so retain that connection here.
const openFiles = new Map<string, "open" | SQLiteDatabase>();
// The two APIs use the same identity. Normalize the household UUID before
// selecting a cache so alternate spellings don't split an offline queue.
const identity = groceryExchangeSchemas().request.pick({ account: true, household: true });

/** Opt into one persistent Expo database per server. Keep this handle across sign-ins. */
export function openExpoStore(serverKey: string) {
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
  let state: "open" | "closing" | "closed" = "open";

  return {
    openSession(scope: Scope, send: SessionTransport) {
      if (state !== "open") throw new Error("Store closed");
      // Even a failed switch must revoke the previous reader and its requests.
      delete device.active;
      const library = new Library(device, identity.parse(scope), recipeFetch(send));
      const exchange = groceryExchange(send);
      return { library, syncGroceries: () => library.groceries.sync(exchange) };
    },

    /** Stop all access without signing out or discarding any saved data. */
    close() {
      if (state === "closed") return;
      state = "closing";
      delete device.active;
      db.closeSync();
      openFiles.delete(file);
      state = "closed";
    },
  };
}
