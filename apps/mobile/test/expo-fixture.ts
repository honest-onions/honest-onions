import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { authenticateAsync } from "expo-local-authentication";
import type { getItem, setItem } from "expo-secure-store";
import { onTestFinished, vi } from "vitest";
import { openExpoStore, type SessionTransport, type VerifyOnline } from "../src/expo-store.native.ts";
import type { Scope } from "../src/library.ts";
import type { SnapshotDatabase } from "../src/sqlite.ts";
import { openConnection } from "./sqlite-driver.ts";

type Store = ReturnType<typeof openExpoStore>;
type Connection = SnapshotDatabase & { closeSync(): void };
const expo = vi.hoisted(() => ({
  openDatabaseSync: vi.fn<(file: string) => Connection>(),
  authenticateAsync: vi.fn<typeof authenticateAsync>(),
  getItem: vi.fn<typeof getItem>(),
  setItem: vi.fn<typeof setItem>(),
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
}));
vi.mock("expo-sqlite", () => expo);
vi.mock("expo-local-authentication", () => expo);
vi.mock("expo-secure-store", () => expo);

export { expo };

/** Exercise the native store with a temporary Node SQLite file for each key. */
export function expoStores() {
  const dir = mkdtempSync(join(import.meta.dirname, "../node_modules/.expo-store-"));
  const stores: Store[] = [];
  const close = vi.fn();
  const reads = vi.fn<(key: string) => void>();
  const write = vi.fn<(sql: string, ...parameters: string[]) => void>();
  const verify = vi.fn<VerifyOnline>(() => Promise.reject(new Error("Online verification required")));
  const secure = new Map<string, string>();
  expo.authenticateAsync.mockReset().mockResolvedValue({ success: true });
  expo.getItem.mockReset().mockImplementation((key) => secure.get(key) ?? null);
  expo.setItem.mockReset().mockImplementation((key, value) => {
    secure.set(key, value);
  });
  expo.openDatabaseSync.mockReset().mockImplementation((file) => {
    const { db, connection } = openConnection(join(dir, file));
    return {
      ...connection,
      getFirstSync(sql, ...parameters) {
        if (parameters[0]) reads(parameters[0]);
        return connection.getFirstSync(sql, ...parameters);
      },
      runSync(sql, ...parameters) {
        write(sql, ...parameters);
        return connection.runSync(sql, ...parameters);
      },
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
    reads,
    write,
    secure,
    verify,
    open: (key = "test") => {
      const store = openExpoStore(key, verify);
      stores.push(store);
      return store;
    },
    signIn: (store: Store, scope: Scope, send: SessionTransport) => {
      verify.mockImplementationOnce((serverKey) => Promise.resolve({ serverKey, scope, send }));
      return store.signIn();
    },
  };
}
