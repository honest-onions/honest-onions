import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openExpoStore, type SessionTransport } from "../src/expo-store.native.ts";
import { fixture } from "../src/fakes.ts";
import type { SnapshotDatabase } from "../src/sqlite.ts";
import { openConnection } from "./sqlite-driver.ts";

type Connection = SnapshotDatabase & { closeSync(): void };
const expo = vi.hoisted(() => ({ openDatabaseSync: vi.fn<(file: string) => Connection>() }));
vi.mock("expo-sqlite", () => expo);

function setup() {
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

const home = { account: "Alex", household: "00000000-0000-4000-8000-00000000000a" };
const recipes = fixture("Home");
const add = {
  type: "put",
  kind: "grocery",
  rowId: "00000000-0000-4000-8000-000000000002",
  opId: "00000000-0000-4000-8000-000000000003",
  fields: { text: "Milk" },
} as const;
const milk = { kind: add.kind, rowId: add.rowId, fields: add.fields, deleted: false };
const reply = (data: unknown) => Promise.resolve({ status: 200, text: () => Promise.resolve(JSON.stringify(data)) });
const send: SessionTransport = (path, _request) =>
  path === "/api/v1/sync/fetch" ? reply({ ...recipes.initial, more: false }) : reply({ cursor: 1, rows: [milk] });

it("uses a dedicated file per server and syncs only on request, including a queue saved before restart", async () => {
  const { open } = setup();
  const store = open();
  expect(expo.openDatabaseSync).toHaveBeenCalledWith("honest-onions-test.sqlite", { useNewConnection: true });
  const first = vi.fn(send);
  const { library } = store.openSession({ ...home, household: home.household.toUpperCase() }, first);
  library.groceries.edit(add);
  expect(first).not.toHaveBeenCalled();
  expect(await library.refresh()).toBe(true);
  expect(first).toHaveBeenCalledExactlyOnceWith("/api/v1/sync/fetch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: expect.any(String),
  });
  expect(JSON.parse(first.mock.calls[0]![1].body)).toEqual({ scope: home, have: [] });
  store.close();

  const next = vi.fn(send);
  const separate = open("another").openSession(home, next).library;
  expect(separate.hasSnapshot).toBe(false);
  expect(separate.groceries.items).toEqual([]);
  const current = open().openSession(home, next);
  expect(current.library.refs).toEqual(recipes.initial.refs);
  expect(current.library.open(recipes.soup.id)?.lock.broth).toBe(recipes.broth.id);
  expect(current.library.open(recipes.broth.id)).toEqual(recipes.broth.body);
  expect(current.library.groceries.items).toEqual([milk]);
  expect(current.library.groceries.queued).toBe(1);
  expect(next).not.toHaveBeenCalled();
  expect(await current.syncGroceries()).toBe(true);
  expect(next).toHaveBeenCalledExactlyOnceWith("/api/v1/grocery/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: expect.any(String),
  });
  expect(JSON.parse(next.mock.calls[0]![1].body)).toEqual({ ...home, cursor: 0, ops: [add] });
  expect(current.library.groceries.queued).toBe(0);
  expect(first).toHaveBeenCalledTimes(1);
});

it.each(["account", "household", "invalid scope", "close", "logout"])(
  "revokes both readers and ignores late replies on %s",
  async (change) => {
    const { open } = setup();
    let store = open();
    const transport = vi.fn(send);
    const old = store.openSession(home, transport);
    old.library.groceries.edit(add);
    const recipesPending = old.library.refresh();
    const groceriesPending = old.syncGroceries();
    if (change === "close") {
      store.close();
      expect(() => store.openSession(home, send)).toThrow("closed");
      store = open();
    } else if (change === "logout") {
      expect(() => {
        old.library.logout();
      }).toThrow("Unsent grocery edits");
    } else if (change === "invalid scope") {
      expect(() => store.openSession({ ...home, household: "invalid" }, send)).toThrow();
    } else {
      const account = change === "account" ? "Sam" : home.account;
      const household = change === "household" ? add.rowId : home.household;
      const other = store.openSession({ account, household }, send).library;
      expect(other.groceries.items).toEqual([]);
    }
    expect(old.library.active).toBe(false);
    expect(old.library.groceries.items).toEqual([]);
    expect(() => {
      old.library.groceries.edit(add);
    }).toThrow("Signed out");
    const current = store.openSession(home, send);
    expect(await recipesPending).toBe(false);
    expect(await groceriesPending).toBe(false);
    expect(await old.library.refresh()).toBe(false);
    expect(await old.syncGroceries()).toBe(false);
    expect(transport).toHaveBeenCalledTimes(2);
    old.library.logout();
    expect(current.library.active).toBe(true);
    const saved = store.openSession(home, send);
    expect(saved.library.hasSnapshot).toBe(false);
    expect(saved.library.groceries.queued).toBe(1);
    expect(await saved.syncGroceries()).toBe(true);
    expect(await saved.library.refresh()).toBe(true);
    saved.library.logout();
    const erased = store.openSession(home, send).library;
    expect(erased.hasSnapshot).toBe(false);
    expect(erased.groceries.items).toEqual([]);
  },
);

it("rejects paths, aliases and a second owner, including while close needs a retry", () => {
  const { open, close } = setup();
  for (const key of ["", "../test", "/test", "TEST", "test.sqlite", "x".repeat(65)]) {
    expect(() => open(key)).toThrow("Invalid server key");
  }
  const store = open();
  const { library } = store.openSession(home, send);
  expect(() => open()).toThrow("already open");
  expect(expo.openDatabaseSync).toHaveBeenCalledTimes(1);
  close.mockImplementationOnce(() => {
    throw new Error("Busy");
  });
  expect(() => {
    store.close();
  }).toThrow("Busy");
  expect(library.active).toBe(false);
  expect(() => store.openSession(home, send)).toThrow("closed");
  expect(() => open()).toThrow("already open");
  store.close();
  const next = open();
  store.close();
  expect(close).toHaveBeenCalledTimes(2);
  expect(() => open()).toThrow("already open");
  expect(next.openSession(home, send).library.active).toBe(true);
});

it("closes a connection that fails setup and allows another open", () => {
  const { open } = setup();
  const { db, connection } = openConnection(":memory:");
  db.exec("PRAGMA query_only = ON");
  expo.openDatabaseSync.mockReturnValueOnce({
    ...connection,
    closeSync() {
      db.close();
    },
  });
  expect(() => open()).toThrow();
  expect(db.isOpen).toBe(false);
  expect(open().openSession(home, send).library.active).toBe(true);
});

it("retries a failed setup's cleanup before opening a replacement connection", () => {
  const { open } = setup();
  const { db, connection } = openConnection(":memory:");
  db.exec("PRAGMA query_only = ON");
  const busy = new Error("Busy");
  let attempts = 0;
  expo.openDatabaseSync.mockReturnValueOnce({
    ...connection,
    closeSync() {
      if (++attempts < 3) throw busy;
      db.close();
    },
  });

  let failure: unknown;
  try {
    open();
  } catch (error) {
    failure = error;
  }
  expect(db.isOpen).toBe(true);
  expect(() => open()).toThrow(busy);
  expect(expo.openDatabaseSync).toHaveBeenCalledTimes(1);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure).toMatchObject({ errors: [{ message: expect.stringContaining("readonly") }, busy] });

  expect(open().openSession(home, send).library.active).toBe(true);
  expect(db.isOpen).toBe(false);
  expect(expo.openDatabaseSync).toHaveBeenCalledTimes(2);
});
