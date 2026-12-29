import { expect, it, vi } from "vitest";
import type { SessionTransport } from "../src/expo-store.native.ts";
import { fixture } from "../src/fakes.ts";
import { expo, expoStores } from "./expo-fixture.ts";
import { openConnection } from "./sqlite-driver.ts";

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
  const { open, signIn } = expoStores();
  const store = open();
  expect(expo.openDatabaseSync).toHaveBeenCalledWith("honest-onions-test.sqlite", { useNewConnection: true });
  const first = vi.fn(send);
  const { library } = await signIn(store, { ...home, household: home.household.toUpperCase() }, first);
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
  const separate = (await signIn(open("another"), home, next)).library;
  expect(separate.hasSnapshot).toBe(false);
  expect(separate.groceries.items).toEqual([]);
  const restarted = open();
  const current = await restarted.unlock();
  expect(current.library.refs).toEqual(recipes.initial.refs);
  expect(current.library.open(recipes.soup.id)?.lock.broth).toBe(recipes.broth.id);
  expect(current.library.open(recipes.broth.id)).toEqual(recipes.broth.body);
  expect(current.library.groceries.items).toEqual([milk]);
  expect(current.library.groceries.queued).toBe(1);
  expect(next).not.toHaveBeenCalled();
  expect(await current.syncGroceries()).toBe(false);
  expect(await current.library.refresh()).toBe(false);
  expect(current.library.refs).toEqual(recipes.initial.refs);
  const online = await signIn(restarted, home, next);
  expect(await online.syncGroceries()).toBe(true);
  expect(next).toHaveBeenCalledExactlyOnceWith("/api/v1/grocery/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: expect.any(String),
  });
  expect(JSON.parse(next.mock.calls[0]![1].body)).toEqual({ ...home, cursor: 0, ops: [add] });
  expect(online.library.groceries.queued).toBe(0);
  expect(first).toHaveBeenCalledTimes(1);
});

it.each(["account", "household", "invalid scope", "close", "logout"])(
  "revokes both readers and ignores late replies on %s",
  async (change) => {
    const { open, signIn } = expoStores();
    let store = open();
    const transport = vi.fn(send);
    const old = await signIn(store, home, transport);
    old.library.groceries.edit(add);
    const recipesPending = old.library.refresh();
    const groceriesPending = old.syncGroceries();
    if (change === "close") {
      store.close();
      await expect(store.signIn()).rejects.toThrow("closed");
      store = open();
    } else if (change === "logout") {
      expect(() => {
        old.library.logout();
      }).toThrow("Unsent grocery edits");
    } else if (change === "invalid scope") {
      await expect(signIn(store, { ...home, household: "invalid" }, send)).rejects.toThrow();
    } else {
      const account = change === "account" ? "Sam" : home.account;
      const household = change === "household" ? add.rowId : home.household;
      const other = (await signIn(store, { account, household }, send)).library;
      expect(other.groceries.items).toEqual([]);
      old.library.logout();
      const latest = await store.unlock();
      expect(latest.library.scope).toEqual({ account, household });
      expect(latest.library.groceries.items).toEqual([]);
    }
    expect(old.library.active).toBe(false);
    expect(old.library.groceries.items).toEqual([]);
    expect(() => {
      old.library.groceries.edit(add);
    }).toThrow("Signed out");
    const current = await signIn(store, home, send);
    expect(await recipesPending).toBe(false);
    expect(await groceriesPending).toBe(false);
    expect(await old.library.refresh()).toBe(false);
    expect(await old.syncGroceries()).toBe(false);
    expect(transport).toHaveBeenCalledTimes(2);
    old.library.logout();
    expect(current.library.active).toBe(true);
    const saved = await signIn(store, home, send);
    expect(saved.library.hasSnapshot).toBe(false);
    expect(saved.library.groceries.queued).toBe(1);
    expect(await saved.syncGroceries()).toBe(true);
    expect(await saved.library.refresh()).toBe(true);
    saved.library.logout();
    const erased = (await signIn(store, home, send)).library;
    expect(erased.hasSnapshot).toBe(false);
    expect(erased.groceries.items).toEqual([]);
  },
);

it("rejects paths, aliases and a second owner, including while close needs a retry", async () => {
  const { open, close, signIn } = expoStores();
  for (const key of ["", "../test", "/test", "TEST", "test.sqlite", "x".repeat(65)]) {
    expect(() => open(key)).toThrow("Invalid server key");
  }
  const store = open();
  const { library } = await signIn(store, home, send);
  expect(() => open()).toThrow("already open");
  expect(expo.openDatabaseSync).toHaveBeenCalledTimes(1);
  close.mockImplementationOnce(() => {
    throw new Error("Busy");
  });
  expect(() => {
    store.close();
  }).toThrow("Busy");
  expect(library.active).toBe(false);
  await expect(store.signIn()).rejects.toThrow("closed");
  expect(() => open()).toThrow("already open");
  store.close();
  const next = open();
  store.close();
  expect(close).toHaveBeenCalledTimes(2);
  expect(() => open()).toThrow("already open");
  expect((await signIn(next, home, send)).library.active).toBe(true);
});

it("closes a connection that fails setup and allows another open", async () => {
  const { open, signIn } = expoStores();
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
  expect((await signIn(open(), home, send)).library.active).toBe(true);
});

it("retries a failed setup's cleanup before opening a replacement connection", async () => {
  const { open, signIn } = expoStores();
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

  expect((await signIn(open(), home, send)).library.active).toBe(true);
  expect(db.isOpen).toBe(false);
  expect(expo.openDatabaseSync).toHaveBeenCalledTimes(2);
});

const garden = { account: "Sam", household: add.rowId };

it.each(["library", "store"])(
  "requires verified recovery of pending edits after %s sign-out and restart",
  async (source) => {
    const { open, signIn, reads } = expoStores();
    const store = open();
    const original = await signIn(store, home, send);
    original.library.groceries.edit(add);
    const { library } = await store.unlock();
    expect(library.groceries.items).toEqual([milk]);
    expect(() => {
      if (source === "library") library.logout();
      else store.logout();
    }).toThrow("Unsent grocery edits");
    expect(library.groceries.items).toEqual([]);
    store.close();

    const restarted = open();
    expect(restarted).not.toHaveProperty("openSession");
    reads.mockClear();
    await expect(restarted.unlock()).rejects.toThrow("Sign in online");
    expect(reads).not.toHaveBeenCalled();
    await expect(restarted.signIn()).rejects.toThrow("Online verification required");
    const other = await signIn(restarted, garden, send);
    expect(other.library.groceries.items).toEqual([]);
    restarted.close();

    const shared = open();
    const unlocked = await shared.unlock();
    expect(unlocked.library.scope).toEqual(garden);
    expect(unlocked.library.groceries.queued).toBe(0);
    const recovered = await signIn(shared, home, send);
    expect(recovered.library.groceries.items).toEqual([milk]);
    expect(recovered.library.groceries.queued).toBe(1);
    expect(await recovered.syncGroceries()).toBe(true);
    shared.logout();
    shared.close();
    await expect(open().unlock()).rejects.toThrow("Sign in online");
  },
);

it("requires a successful device prompt before reading private metadata or snapshots on every offline open", async () => {
  const { open, signIn, secure, reads, verify } = expoStores();
  const store = open();
  await expect(store.unlock()).rejects.toThrow("Sign in online");
  const original = await signIn(store, home, send);
  expect(await original.library.refresh()).toBe(true);
  original.library.groceries.edit(add);
  store.close();

  expect(secure.size).toBe(1);
  const [key, value] = [...secure.entries()][0]!;
  expect(JSON.parse(value)).toEqual({ serverKey: "test", scope: home, marker: expect.any(String) });
  expect(expo.setItem).toHaveBeenLastCalledWith(key, value, {
    keychainService: "org.honestonions.offline",
    keychainAccessible: expo.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  });

  const restarted = open();
  reads.mockClear();
  expo.getItem.mockClear();
  for (const error of ["user_cancel", "passcode_not_set", "not_available", "authentication_failed"] as const) {
    expo.authenticateAsync.mockResolvedValueOnce({ success: false, error });
    await expect(restarted.unlock()).rejects.toThrow("Device unlock required");
  }
  expo.authenticateAsync.mockRejectedValueOnce(new Error("Prompt unavailable"));
  await expect(restarted.unlock()).rejects.toThrow("Prompt unavailable");
  expect(reads).not.toHaveBeenCalled();
  expect(expo.getItem).not.toHaveBeenCalled();
  expect(expo.authenticateAsync).toHaveBeenLastCalledWith(expect.objectContaining({ disableDeviceFallback: false }));
  const { library } = await restarted.unlock();
  expect(library.refs).toEqual(recipes.initial.refs);
  expect(library.groceries.items).toEqual([milk]);
  expect(verify).toHaveBeenCalledExactlyOnceWith("test");
  expo.authenticateAsync.mockResolvedValueOnce({ success: false, error: "lockout" });
  await expect(restarted.unlock()).rejects.toThrow("Device unlock required");
  expect(library.active).toBe(false);
});

it("rejects missing, malformed, cross-server and stale records without reading a recipe or grocery row", async () => {
  const { open, signIn, secure, reads } = expoStores();
  const store = open();
  const owner = await signIn(store, home, send);
  owner.library.groceries.edit(add);
  const [key, stale] = [...secure.entries()][0]!;
  await signIn(store, garden, send);
  const current = secure.get(key)!;
  store.close();

  const restarted = open();
  reads.mockClear();
  secure.delete(key);
  await expect(restarted.unlock()).rejects.toThrow("Sign in online");
  expo.getItem.mockImplementationOnce(() => {
    throw new Error("Locked");
  });
  await expect(restarted.unlock()).rejects.toThrow("Locked");
  for (const invalid of ["{", "{}", current.replace('"test"', '"another"'), current.replace(add.rowId, "invalid")]) {
    secure.set(key, invalid);
    await expect(restarted.unlock()).rejects.toThrow();
  }
  expect(reads).not.toHaveBeenCalled();
  secure.set(key, stale);
  await expect(restarted.unlock()).rejects.toThrow("Sign in online");
  expect(reads.mock.calls).toEqual([["offline-access"]]);
  secure.set(key, current);
  expect((await restarted.unlock()).library.scope).toEqual(garden);
});

it.each(["refused", "wrong server", "invalid household", "missing secure write"])(
  "blocks both readers and offline restart after a failed sign-in (%s)",
  async (failure) => {
    const { open, signIn, verify, reads, secure } = expoStores();
    const store = open();
    const previous = await signIn(store, home, send);
    previous.library.groceries.edit(add);
    reads.mockClear();
    if (failure === "missing secure write") {
      expo.setItem.mockImplementation((key, value) => {
        if (!value) secure.set(key, value);
      });
    }
    if (failure !== "refused") {
      const serverKey = failure === "wrong server" ? "another" : "test";
      const scope = failure === "invalid household" ? { ...home, household: "invalid" } : home;
      verify.mockResolvedValueOnce({ serverKey, scope, send });
    }
    const pending = store.signIn();
    expect(previous.library.active).toBe(false);
    expect(previous.library.groceries.items).toEqual([]);
    await expect(pending).rejects.toThrow();
    store.close();
    await expect(open().unlock()).rejects.toThrow("Sign in online");
    expect(reads.mock.calls.every(([key]) => key === "offline-access")).toBe(true);
  },
);

for (const auth of ["sign-in", "unlock"]) {
  it.each(["switch", "sign-out", "close", "failed close"])(
    `ignores a late ${auth} after %s, including across database reopen`,
    async (change) => {
      const { open, signIn, verify, reads, close } = expoStores();
      let store = open();
      const original = await signIn(store, home, send);
      original.library.groceries.edit(add);
      const wait = Promise.withResolvers<undefined>();
      if (auth === "sign-in") {
        verify.mockImplementationOnce(async (serverKey) => {
          await wait.promise;
          return { serverKey, scope: home, send };
        });
      } else {
        expo.authenticateAsync.mockImplementationOnce(async () => {
          await wait.promise;
          return { success: true };
        });
      }
      const late = auth === "sign-in" ? store.signIn() : store.unlock();
      expect(original.library.active).toBe(false);
      if (change === "switch") {
        await signIn(store, garden, send);
      } else if (change === "sign-out") {
        store.logout();
      } else {
        if (change === "failed close") {
          close.mockImplementationOnce(() => {
            throw new Error("Busy");
          });
          expect(() => {
            store.close();
          }).toThrow("Busy");
        }
        store.close();
        store = open();
      }
      reads.mockClear();
      expo.getItem.mockClear();
      expo.setItem.mockClear();
      wait.resolve(undefined);
      await expect(late).rejects.toThrow("cancelled");
      expect(reads).not.toHaveBeenCalled();
      expect(expo.getItem).not.toHaveBeenCalled();
      expect(expo.setItem).not.toHaveBeenCalled();
      if (change === "switch") {
        expect((await store.unlock()).library.scope).toEqual(garden);
      } else if (change === "sign-out" || auth === "sign-in") {
        await expect(store.unlock()).rejects.toThrow("Sign in online");
      } else {
        expect((await store.unlock()).library.groceries.items).toEqual([milk]);
      }
    },
  );
}

it.each(["SQLite", "SecureStore", "both"])(
  "prevents offline reopen when %s fails during revocation and supports retry",
  async (failure) => {
    const { open, signIn, reads, write, secure, verify } = expoStores();
    const store = open();
    const { library } = await signIn(store, home, send);
    library.groceries.edit(add);
    const fail = () => {
      throw new Error("Write failed");
    };
    if (failure !== "SQLite") expo.setItem.mockImplementationOnce(fail);
    if (failure !== "SecureStore") write.mockImplementationOnce(fail);
    expect(() => {
      library.logout();
    }).toThrow("Retry sign-out");
    expect(library.active).toBe(false);
    expect(library.groceries.items).toEqual([]);
    store.close();
    reads.mockClear();
    if (failure !== "both") {
      // Drop the in-memory block as on process restart. Either successful
      // wipe must suffice even when the other store retains its old value.
      vi.resetModules();
      const { openExpoStore } = await import("../src/expo-store.native.ts");
      const restarted = openExpoStore("test", verify);
      try {
        await expect(restarted.unlock()).rejects.toThrow("Sign in online");
        expect(reads.mock.calls).toEqual(failure === "SecureStore" ? [["offline-access"]] : []);
      } finally {
        restarted.close();
      }
    }
    const reopened = open();
    reads.mockClear();
    await expect(reopened.unlock()).rejects.toThrow("Sign in online");
    expect(reads).not.toHaveBeenCalled();
    reopened.logout();
    expect([...secure.values()]).toEqual([""]);
    await expect(reopened.unlock()).rejects.toThrow("Sign in online");
    expect((await signIn(reopened, home, send)).library.groceries.items).toEqual([milk]);
  },
);

it("clears offline access even if loading the verified library fails", async () => {
  const { open, signIn, reads } = expoStores();
  const store = open();
  reads.mockImplementation((key) => {
    if (key.startsWith("[")) throw new Error("SQLite read failed");
  });
  await expect(signIn(store, home, send)).rejects.toThrow("SQLite read failed");
  store.close();
  reads.mockReset();
  await expect(open().unlock()).rejects.toThrow("Sign in online");
  expect(reads).not.toHaveBeenCalled();
});
