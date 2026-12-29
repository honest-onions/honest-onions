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
import type { SessionTransport } from "../../mobile/src/expo-store.native.ts";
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
  const { app, mine, theirs, signUp, items } = await groceryHouseholds(await server.freshDatabase());
  const cook = await signUp("cook", mine.id);
  const web = createClient<paths>({
    baseUrl: "http://localhost",
    fetch: async (request) => {
      request.headers.set("Cookie", mine.session);
      return app.request(request);
    },
  });
  const authorized =
    (session: string): SessionTransport =>
    async (path, request) =>
      app.request(path, { ...request, headers: { ...request.headers, Cookie: session } });
  const offline = vi.fn<SessionTransport>(() => Promise.reject(new Error("offline")));
  const { open } = expoStores();
  return { mine, cook, theirs, web, items, authorized, offline, open };
}

test("four offline devices converge with web edits after a lost reply, a later rename and a delete", async () => {
  const { mine, cook, web, authorized, offline, open } = await setup();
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
    return (send = authorized(user.session)) => {
      store?.close();
      store = open(key);
      return store.openSession(user.scope, send);
    };
  }
  const phone = device("owner-phone", mine);
  const tablet = device("owner-tablet", mine);
  const otherPhone = device("cook-phone", cook);
  const otherTablet = device("cook-tablet", cook);
  const devices = [phone, tablet, otherPhone, otherTablet];
  for (const start of devices) expect(await start().syncGroceries()).toBe(true);

  const first = phone(offline).library.groceries;
  first.edit(put(1, milk, { text: "oat milk" }));
  first.edit(put(2, uuid(10), { text: "oats", checked: false }));
  otherPhone(offline).library.groceries.edit(put(3, milk, { text: "soy milk" }));
  tablet(offline).library.groceries.edit({ type: "delete", kind: "grocery", opId: uuid(4), rowId: rice });
  const last = otherTablet(offline).library.groceries;
  last.edit(put(5, rice, { checked: true }));
  last.edit(put(6, uuid(11), { text: "oats", checked: false }));
  expect(offline).not.toHaveBeenCalled();
  expect(await webList()).toEqual(
    new Map([
      [milk, { text: "milk", checked: false }],
      [rice, { text: "rice", checked: false }],
    ]),
  );

  // The server commits both edits. A retry must not send a fresh rename.
  const send = authorized(mine.session);
  const lost = vi.fn<SessionTransport>(async (path, request) => {
    await send(path, request);
    throw new Error("lost reply");
  });
  const early = phone(lost);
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
  expect(await otherPhone().syncGroceries()).toBe(true);
  expect(await tablet().syncGroceries()).toBe(true);
  const stale = otherTablet();
  expect(await stale.syncGroceries()).toBe(true);
  expect(stale.library.groceries.conflicts).toEqual({ deleted: 1, overwritten: new Set() });

  const retry = vi.fn(send);
  const reopened = phone(retry);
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
  for (const start of devices) {
    expect(await start().syncGroceries()).toBe(true);
    const saved = start(offline).library.groceries;
    expect(saved.queued).toBe(0);
    expect(new Map(saved.items.map(({ rowId, fields }) => [rowId, fields]))).toEqual(expected);
  }
  expect(offline).not.toHaveBeenCalled();
});

test("a shared device keeps offline recipes and pending ticks private to the original account and household", async () => {
  const { mine, cook, theirs, web, items, authorized, offline, open } = await setup();
  const added = await web.POST("/api/v1/grocery/from-recipe", { body: { ref: "pie-dough" } });
  expect(added.response.status).toBe(201);
  const item = (await items()).find((row) => row.id === added.data!.ids[0])!;
  const store = open();
  const owner = store.openSession(mine.scope, authorized(mine.session));
  expect(await owner.syncGroceries()).toBe(true);
  owner.library.groceries.edit(put(1, item.id, { checked: true }));
  expect(await owner.library.refresh()).toBe(true);
  const expectedDough = canonicalVersion(versionOf(DOUGH));
  const dough = owner.library.refs.find((ref) => ref.name === "pie-dough")!;
  store.close();

  const shared = open();
  const saved = shared.openSession(mine.scope, offline).library;
  expect(saved.open(dough.target)).toEqual(expectedDough);
  expect(saved.groceries.queued).toBe(1);
  expect(saved.groceries.items.find((row) => row.rowId === item.id)?.fields).toEqual({
    text: item.text,
    checked: true,
  });
  expect(offline).not.toHaveBeenCalled();

  // A changed login cannot refresh either cache on behalf of the previous user.
  const switched = shared.openSession(mine.scope, authorized(cook.session));
  expect(saved.status).toBe("signed-out");
  expect(saved.groceries.items).toEqual([]);
  expect(await switched.library.refresh()).toBe(false);
  expect(await switched.syncGroceries()).toBe(false);
  expect(switched.library.groceries.syncFailure).toBe("access");

  const member = shared.openSession(cook.scope, authorized(cook.session));
  expect(member.library.hasSnapshot).toBe(false);
  expect(member.library.groceries.queued).toBe(0);
  expect(await member.syncGroceries()).toBe(true);
  expect(member.library.groceries.items.find((row) => row.rowId === item.id)?.fields.checked).toBe(false);

  // Reuse the same row and operation IDs in an unrelated household.
  const other = shared.openSession(theirs.scope, authorized(theirs.session));
  expect(await other.library.refresh()).toBe(true);
  expect(other.library.open(dough.target)).toBeUndefined();
  expect(await other.syncGroceries()).toBe(true);
  expect(other.library.groceries.items).toEqual([]);
  other.library.groceries.edit(put(1, item.id, { text: "tea" }));
  expect(await other.syncGroceries()).toBe(true);

  const resumed = shared.openSession(mine.scope, authorized(mine.session));
  expect(resumed.library.open(dough.target)).toEqual(expectedDough);
  expect(resumed.library.groceries.queued).toBe(1);
  expect(await resumed.syncGroceries()).toBe(true);
  expect(resumed.library.groceries.queued).toBe(0);
  expect((await items(cook.session)).find((row) => row.id === item.id)).toEqual({ ...item, checked: true });
  expect(await items(theirs.session)).toMatchObject([{ id: item.id, text: "tea", checked: false }]);
});
