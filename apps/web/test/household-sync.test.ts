// Each simulated device has its own SQLite file. The web client and both
// transports in the Expo store use the same in-process API and Postgres.
import { canonicalVersion } from "@honestonions/recipe-schema";
import createClient from "openapi-fetch";
import { beforeAll, expect, test, vi } from "vitest";
import {
  DOUGH,
  groceryHouseholds,
  startTestServer,
  type TestServer,
  versionOf,
} from "../../api/test/grocery-fixture.ts";
import { verifySession, type SignedInTransport } from "../../mobile/src/verify-online.ts";
import { expoStores } from "../../mobile/test/expo-fixture.ts";
import type { paths } from "../src/api/schema.ts";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
  return () => server.stop();
}, 60_000);

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const put = (n: number, rowId: string, fields: Record<string, string | boolean>) => ({
  type: "put" as const,
  kind: "grocery",
  opId: uuid(n),
  rowId,
  fields,
});

async function setup() {
  const database = await server.freshDatabase();
  const { app, mine, theirs, signUp, items } = await groceryHouseholds(database);
  const cook = await signUp("cook", mine.id);
  const web = createClient<paths>({
    baseUrl: "http://localhost",
    fetch: async (request) => {
      request.headers.set("Cookie", mine.session);
      return app.request(request);
    },
  });
  const mobileRequests = vi.fn();
  const authorized =
    (session: string): SignedInTransport =>
    async (path, request) => {
      mobileRequests();
      return app.request(path, { ...request, headers: { ...request.headers, Cookie: session } });
    };
  const { open, verify } = expoStores();
  const signIn = (store: ReturnType<typeof open>, send: SignedInTransport, key = "test") => {
    verify.mockImplementationOnce(verifySession(key, send));
    return store.signIn();
  };
  return { app, database, mine, cook, theirs, web, items, authorized, mobileRequests, open, signIn, verify };
}

test("four offline devices converge with web edits after a lost reply, a later rename and a delete", async () => {
  const { mine, cook, web, authorized, mobileRequests, open, signIn, verify } = await setup();
  const add = async (text: string) => {
    const result = await web.POST("/api/v1/grocery", { body: { text } });
    expect(result.response.status).toBe(201);
    return result.data!.id;
  };
  const webList = async () => {
    const { data } = await web.GET("/api/v1/grocery");
    return new Map(data!.items.map(({ id, text, checked }) => [id, { text, checked }]));
  };
  const milk = await add("milk");
  const rice = await add("rice");

  function device(key: string, user: typeof mine) {
    let store: ReturnType<typeof open> | undefined;
    function restart() {
      store?.close();
      store = open(key);
      return store;
    }
    return {
      online: (send = authorized(user.session)) => signIn(restart(), send, key),
      offline: async () => (await restart().unlock()).library.groceries,
    };
  }
  const phone = device("owner-phone", mine);
  const tablet = device("owner-tablet", mine);
  const otherPhone = device("cook-phone", cook);
  const otherTablet = device("cook-tablet", cook);
  const devices = [phone, tablet, otherPhone, otherTablet];
  for (const device of devices) {
    const online = await device.online();
    expect(await online.syncGroceries()).toBe(true);
  }
  verify.mockClear();
  mobileRequests.mockClear();

  const first = await phone.offline();
  first.edit(put(1, milk, { text: "oat milk" }));
  first.edit(put(2, uuid(10), { text: "oats", checked: false }));
  (await otherPhone.offline()).edit(put(3, milk, { text: "soy milk" }));
  (await tablet.offline()).edit({ type: "delete", kind: "grocery", opId: uuid(4), rowId: rice });
  const last = await otherTablet.offline();
  last.edit(put(5, rice, { checked: true }));
  last.edit(put(6, uuid(11), { text: "oats", checked: false }));
  expect(mobileRequests).not.toHaveBeenCalled();
  expect(verify).not.toHaveBeenCalled();
  expect(await webList()).toEqual(
    new Map([
      [milk, { text: "milk", checked: false }],
      [rice, { text: "rice", checked: false }],
    ]),
  );

  // The server commits both edits. A retry must not send a fresh rename.
  const send = authorized(mine.session);
  const lost = vi.fn<SignedInTransport>(async (...request) => {
    const response = await send(...request);
    if (request[0] === "/api/v1/grocery/sync") throw new Error("lost reply");
    return response;
  });
  const early = await phone.online(lost);
  expect(await early.syncGroceries()).toBe(false);
  expect(early.library.groceries.syncFailure).toBe("unavailable");
  expect(await webList()).toEqual(
    new Map([
      [milk, { text: "oat milk", checked: false }],
      [rice, { text: "rice", checked: false }],
      [uuid(10), { text: "oats", checked: false }],
    ]),
  );

  const flour = await add("flour");
  const tick = await web.PATCH("/api/v1/grocery/{id}", { params: { path: { id: milk } }, body: { checked: true } });
  expect(tick.response.status).toBe(204);
  for (const device of [otherPhone, tablet]) {
    const online = await device.online();
    expect(await online.syncGroceries()).toBe(true);
  }
  const stale = await otherTablet.online();
  expect(await stale.syncGroceries()).toBe(true);
  expect(stale.library.groceries.conflicts).toEqual({ deleted: 1, overwritten: new Set() });

  const retry = vi.fn(send);
  const reopened = await phone.online(retry);
  expect(reopened.library.groceries.queued).toBe(2);
  expect(await reopened.syncGroceries()).toBe(true);
  expect(retry.mock.calls).toEqual(lost.mock.calls);
  expect(reopened.library.groceries.queued).toBe(0);
  expect(reopened.library.groceries.conflicts).toEqual({ deleted: 0, overwritten: new Set([milk]) });

  // Compare by row ID. Both independent adds survive even with identical labels.
  const expected = new Map([
    [milk, { text: "soy milk", checked: true }],
    [uuid(10), { text: "oats", checked: false }],
    [uuid(11), { text: "oats", checked: false }],
    [flour, { text: "flour", checked: false }],
  ]);
  expect(await webList()).toEqual(expected);
  for (const device of devices) {
    const online = await device.online();
    expect(await online.syncGroceries()).toBe(true);
    mobileRequests.mockClear();
    verify.mockClear();
    const saved = await device.offline();
    expect(verify).not.toHaveBeenCalled();
    expect(mobileRequests).not.toHaveBeenCalled();
    expect(saved.queued).toBe(0);
    expect(new Map(saved.items.map(({ rowId, fields }) => [rowId, fields]))).toEqual(expected);
  }
});

test("a shared device keeps offline recipes and pending ticks private to the original account and household", async () => {
  const { mine, cook, theirs, web, items, authorized, mobileRequests, open, signIn, verify } = await setup();
  const added = await web.POST("/api/v1/grocery/from-recipe", { body: { ref: "pie-dough" } });
  expect(added.response.status).toBe(201);
  const item = (await items()).find((row) => row.id === added.data!.ids[0])!;
  const store = open();
  const owner = await signIn(store, authorized(mine.session));
  expect(owner.library.scope).toEqual(mine.scope);
  expect(await owner.syncGroceries()).toBe(true);
  owner.library.groceries.edit(put(1, item.id, { checked: true }));
  expect(await owner.library.refresh()).toBe(true);
  const expectedDough = canonicalVersion(versionOf(DOUGH));
  const dough = owner.library.refs.find((ref) => ref.name === "pie-dough")!;
  store.close();

  mobileRequests.mockClear();
  const shared = open();
  const saved = (await shared.unlock()).library;
  expect(verify).toHaveBeenCalledTimes(1);
  expect(saved.open(dough.target)).toEqual(expectedDough);
  expect(saved.groceries.queued).toBe(1);
  expect(saved.groceries.items.find((row) => row.rowId === item.id)?.fields).toEqual({
    text: item.text,
    checked: true,
  });
  expect(mobileRequests).not.toHaveBeenCalled();

  // A changed login cannot refresh either cache on behalf of the previous user.
  let login = authorized(mine.session);
  const switched = await signIn(shared, (...request) => login(...request));
  login = authorized(cook.session);
  expect(saved.status).toBe("signed-out");
  expect(saved.groceries.items).toEqual([]);
  expect(await switched.library.refresh()).toBe(false);
  expect(await switched.syncGroceries()).toBe(false);
  expect(switched.library.groceries.syncFailure).toBe("access");

  const member = await signIn(shared, authorized(cook.session));
  expect(member.library.scope).toEqual(cook.scope);
  expect(member.library.hasSnapshot).toBe(false);
  expect(member.library.groceries.queued).toBe(0);
  expect(await member.syncGroceries()).toBe(true);
  expect(member.library.groceries.items.find((row) => row.rowId === item.id)?.fields.checked).toBe(false);

  // Reuse the same row and operation IDs in an unrelated household.
  const other = await signIn(shared, authorized(theirs.session));
  expect(await other.library.refresh()).toBe(true);
  expect(other.library.open(dough.target)).toBeUndefined();
  expect(await other.syncGroceries()).toBe(true);
  expect(other.library.groceries.items).toEqual([]);
  other.library.groceries.edit(put(1, item.id, { text: "tea" }));
  expect(await other.syncGroceries()).toBe(true);

  const resumed = await signIn(shared, authorized(mine.session));
  expect(resumed.library.open(dough.target)).toEqual(expectedDough);
  expect(resumed.library.groceries.queued).toBe(1);
  expect(await resumed.syncGroceries()).toBe(true);
  expect(resumed.library.groceries.queued).toBe(0);
  expect((await items(cook.session)).find((row) => row.id === item.id)).toEqual({ ...item, checked: true });
  expect(await items(theirs.session)).toMatchObject([{ id: item.id, text: "tea", checked: false }]);
});

test("a household move requires fresh verification and removal blocks offline restart", async () => {
  const { database, mine, theirs, authorized, open, verify } = await setup();
  verify.mockImplementation(verifySession("test", authorized(mine.session)));
  const store = open();
  const original = await store.signIn();
  original.library.groceries.edit(put(1, uuid(2), { text: "oats" }));
  await database.migrator.query("update member set household_id = $1 where user_id = $2", [
    theirs.id,
    mine.scope.account,
  ]);
  expect(await original.library.refresh()).toBe(false);
  expect(await original.syncGroceries()).toBe(false);
  expect(original.library.groceries.queued).toBe(1);

  const moved = await store.signIn();
  expect(original.library.active).toBe(false);
  expect(moved.library.scope).toEqual({ account: mine.scope.account, household: theirs.id });
  expect(moved.library.groceries.queued).toBe(0);
  expect(await moved.syncGroceries()).toBe(true);
  expect(moved.library.groceries.items).toEqual([]);
  await database.migrator.query("delete from member where user_id = $1", [mine.scope.account]);
  await expect(store.signIn()).rejects.toThrow("Could not verify session");
  expect(moved.library.active).toBe(false);
  store.close();
  await expect(open().unlock()).rejects.toThrow("Sign in online");
});

test("a late scope reply cannot undo a new login or sign-out, even after a restart", async () => {
  const { app, mine, cook, authorized, open, verify } = await setup();
  const store = open();
  const send = vi.fn(authorized(mine.session));
  verify.mockImplementation(verifySession("test", send));
  const owner = await store.signIn();
  expect(send).toHaveBeenCalledExactlyOnceWith("/api/v1/sync/scope", {
    method: "GET",
    cache: "no-store",
    redirect: "error",
    headers: { Accept: "application/json", "Cache-Control": "no-cache, no-store" },
  });

  async function delaySignIn(session: string) {
    const ready = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    send.mockImplementationOnce(async (...request) => {
      const response = await authorized(session)(...request);
      ready.resolve(undefined);
      await release.promise;
      return response;
    });
    const pending = store.signIn();
    await ready.promise;
    return { pending, release: release.resolve };
  }

  const stale = await delaySignIn(mine.session);
  expect(owner.library.active).toBe(false);
  send.mockImplementation(authorized(cook.session));
  const member = await store.signIn();
  stale.release(undefined);
  await expect(stale.pending).rejects.toThrow("cancelled");
  expect(member.library.active).toBe(true);
  expect((await store.unlock()).library.scope).toEqual(cook.scope);

  const late = await delaySignIn(cook.session);
  store.logout();
  const signedOut = await app.request("/api/auth/sign-out", {
    method: "POST",
    headers: { Cookie: cook.session, Origin: "http://localhost", "Content-Type": "application/json" },
    body: "{}",
  });
  expect(signedOut.status).toBe(200);
  store.close();
  const restarted = open();
  late.release(undefined);
  await expect(late.pending).rejects.toThrow("cancelled");
  await expect(restarted.unlock()).rejects.toThrow("Sign in online");
  await expect(restarted.signIn()).rejects.toThrow("Could not verify session");
  await expect(restarted.unlock()).rejects.toThrow("Sign in online");
});
