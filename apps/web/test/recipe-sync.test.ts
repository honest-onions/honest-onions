// A typed web client saves recipes. An authorized phone reads them over the
// in-process API and reopens its own SQLite file with no server connection.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import createClient from "openapi-fetch";
import { beforeAll, expect, onTestFinished, test } from "vitest";
import { soupHistory, startTestServer, syncHouseholds, type TestServer, version } from "../../api/test/sync-fixture.ts";
import { Library, scopeKey, type Entry } from "../../mobile/src/library.ts";
import { recipeFetch, type RecipeTransport } from "../../mobile/src/recipe-fetch.ts";
import { openDevice } from "../../mobile/test/sqlite-driver.ts";
import type { components, paths } from "../src/api/schema.ts";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
  return () => server.stop();
}, 60_000);

const offline = recipeFetch(() => Promise.reject(new Error("offline")));
const move = (name: string, target: string, expected: string | null = null) => ({ name, target, expected });

async function setup() {
  const { app, mine, theirs, signUp } = await syncHouseholds(await server.freshDatabase());
  const publish = async (objects: Entry[], refs: ReturnType<typeof move>[], owner = mine) => {
    const web = createClient<paths>({
      baseUrl: "http://localhost",
      fetch: async (request) => {
        request.headers.set("Cookie", owner.session);
        return app.request(request);
      },
    });
    const result = await web.POST("/api/v1/sync/push", { body: { objects, refs } });
    expect(result.data?.refs.map((ref) => ref.status)).toEqual(refs.map(() => "moved"));
  };
  const authorized =
    (session: string): RecipeTransport =>
    async (path, request) =>
      app.request(path, { ...request, headers: { ...request.headers, Cookie: session } });

  const dir = mkdtempSync(join(import.meta.dirname, "../node_modules/.recipe-"));
  const file = join(dir, "device.sqlite");
  let connection = openDevice(file);
  onTestFinished(() => {
    connection.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const restart = () => {
    connection.db.close();
    connection = openDevice(file);
    return connection.device;
  };
  return { mine, theirs, signUp, publish, authorized, device: connection.device, restart };
}

test("the phone reopens saved history and Locks offline without drafts or another household's recipes", async () => {
  const { mine, theirs, publish, authorized, device, restart } = await setup();
  const { one, two, child } = soupHistory();
  const draft = version("awaiting review", [two.id]);
  const other = version("other household");
  await publish([draft, two, child, one], [move("draft/soup", draft.id), move("soup", two.id)]);
  await publish([other], [move("soup", other.id)], theirs);

  const own = recipeFetch(authorized(mine.session));
  const wrong = new Library(device, theirs.scope, own);
  expect(await wrong.refresh()).toBe(false);
  expect(wrong.hasSnapshot).toBe(false);
  const reader = new Library(device, mine.scope, own);
  expect(await reader.refresh()).toBe(true);
  expect(device.cache.get(scopeKey(mine.scope))).not.toContain(draft.id);

  const switched = new Library(device, theirs.scope, recipeFetch(authorized(theirs.session)));
  expect(reader.status).toBe("signed-out");
  expect(await switched.refresh()).toBe(true);
  expect(switched.open(two.id)).toBeUndefined();
  expect(switched.open(other.id)).toEqual(other.body);

  const reopened = new Library(restart(), mine.scope, offline);
  expect(reopened.status).toBe("ready");
  expect(reopened.refs).toEqual([{ name: "soup", target: two.id, seq: 1 }]);
  expect(reopened.open(two.id)?.lock.use).toBe(child.id);
  expect(reopened.open(child.id)).toEqual(child.body);
  expect(reopened.open(one.id)).toEqual(one.body);
  expect(reopened.open(draft.id)).toBeUndefined();
  expect(reopened.open(other.id)).toBeUndefined();
});

test("switching to another cook between pages stops the refresh and the owner can retry after restart", async () => {
  const { mine, signUp, publish, authorized, device, restart } = await setup();
  const cook = await signUp("cook", mine.scope.household);
  const first = version("first");
  await publish([first], [move("soup", first.id)]);
  const reader = new Library(device, mine.scope, recipeFetch(authorized(mine.session)));
  expect(await reader.refresh()).toBe(true);
  const originalRefs = reader.refs;
  const saved = device.cache.get(scopeKey(mine.scope));

  let tip = first;
  const batch = Array.from({ length: 100 }, (_, i) => {
    tip = version(String(i), [tip.id]);
    return tip;
  });
  const latest = version("latest", [tip.id]);
  await publish(batch, []);
  await publish([latest], [move("soup", latest.id, first.id)]);

  const pages: { body: components["schemas"]["SyncFetchBody"]; status: number }[] = [];
  const fetch = recipeFetch(async (path, request) => {
    // Both users can read the same household and see identical refs.
    const session = pages.length === 1 ? cook.session : mine.session;
    const response = await authorized(session)(path, request);
    pages.push({ body: JSON.parse(request.body), status: response.status });
    return response;
  });
  const refreshing = new Library(device, mine.scope, fetch);
  expect(await refreshing.refresh()).toBe(false);
  const start = { scope: mine.scope, have: [first.id] };
  const next = { scope: mine.scope, have: [tip.id] };
  expect(pages).toEqual([
    { body: start, status: 200 },
    { body: next, status: 404 },
  ]);
  expect(refreshing.refs).toEqual(originalRefs);
  expect(refreshing.open(tip.id)).toBeUndefined();
  expect(device.cache.get(scopeKey(mine.scope))).toBe(saved);

  const retry = new Library(restart(), mine.scope, fetch);
  expect(retry.refs).toEqual(originalRefs);
  expect(await retry.refresh()).toBe(true);
  expect(pages.slice(2)).toEqual([
    { body: start, status: 200 },
    { body: next, status: 200 },
  ]);
  const reopened = new Library(restart(), mine.scope, offline);
  expect(reopened.refs).toEqual([{ name: "soup", target: latest.id, seq: 2 }]);
  for (const object of [first, ...batch, latest]) expect(reopened.open(object.id)).toEqual(object.body);
});
