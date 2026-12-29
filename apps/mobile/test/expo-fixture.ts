import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import { openExpoStore } from "../src/expo-store.native.ts";
import type { SnapshotDatabase } from "../src/sqlite.ts";
import { openConnection } from "./sqlite-driver.ts";

type Connection = SnapshotDatabase & { closeSync(): void };
const expo = vi.hoisted(() => ({ openDatabaseSync: vi.fn<(file: string) => Connection>() }));
vi.mock("expo-sqlite", () => expo);

export { expo };

/** Exercise the native store with a temporary Node SQLite file for each key. */
export function expoStores() {
  const dir = mkdtempSync(join(import.meta.dirname, "../node_modules/.expo-store-"));
  const stores: ReturnType<typeof openExpoStore>[] = [];
  const close = vi.fn();
  expo.openDatabaseSync.mockReset().mockImplementation((file) => {
    const { db, connection } = openConnection(join(dir, file));
    return {
      ...connection,
      closeSync() {
        close();
        db.close();
      },
    };
  });
  onTestFinished(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    close,
    open: (key = "test") => {
      const store = openExpoStore(key);
      stores.push(store);
      return store;
    },
  };
}
