import { schema } from "@honestonions/db";
import type { TestDatabase } from "@honestonions/db/testing";
import { Version, versionId } from "@honestonions/recipe-schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { z } from "zod";
import { SyncFetchBodySchema } from "../src/routes/sync.ts";
import { closureOf, SYNC_BATCH } from "../src/sync.ts";
import { soupHistory, startTestServer, syncHouseholds, type TestServer, version } from "./sync-fixture.ts";

const ORIGIN = "http://localhost";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(async () => {
  await server.stop();
});

const Fetched = z.object({
  refs: z.array(z.object({ name: z.string(), target: z.string(), seq: z.number() })),
  objects: z.array(z.object({ id: z.string(), body: z.unknown() })),
  more: z.boolean(),
});

/** A fresh database with two signed-in household owners. */
async function setup() {
  const database = await server.freshDatabase();
  const { app, mine, theirs } = await syncHouseholds(database);
  const post = (path: "fetch" | "push", body: unknown, session = mine.session) =>
    app.request(`/api/v1/sync/${path}`, {
      method: "POST",
      headers: { Cookie: session, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const push = async (objects: unknown[], refs: unknown[] = [], session = mine.session) => {
    const res = await post("push", { objects, refs }, session);
    expect(res.status).toBe(200);
    return res.json();
  };
  const fetched = async (body: { want?: string[]; have: string[] }, session = mine.session) => {
    const res = await post("fetch", body, session);
    expect(res.status).toBe(200);
    return Fetched.parse(await res.json());
  };
  return { database, scope: mine.scope, otherScope: theirs.scope, theirs: theirs.session, post, push, fetched };
}

const ids = (fetched: z.infer<typeof Fetched>) => fetched.objects.map((object) => object.id);

test("closureOf lists dependencies first, once each, and stops at what's skipped or unknown", () => {
  const graph = new Map([
    ["a", []],
    ["b", ["a"]],
    ["c", ["a", "gone"]],
    ["d", ["b", "c"]],
  ]);
  expect(closureOf(graph, ["d", "d"])).toEqual(["a", "b", "c", "d"]);
  expect(closureOf(graph, ["d"], new Set(["b"]))).toEqual(["a", "c", "d"]);
  expect(closureOf(graph, ["gone"])).toEqual([]);
});

test("a client can fetch past 10,000 saves by listing only the tip of a stored chain", () => {
  const ids = Array.from({ length: 10_000 + SYNC_BATCH + 1 }, (_, i) => "sha-256:" + i.toString(16).padStart(64, "0"));
  const graph = new Map(ids.map((id, i) => [id, ids.slice(Math.max(i - 1, 0), i)]));
  // After 101 full batches, sending every received id fails before the last save arrives.
  const stored = ids.slice(0, -1);
  expect(SyncFetchBodySchema.safeParse({ have: stored }).success).toBe(false);
  const { have } = SyncFetchBodySchema.parse({ have: stored.slice(-1) });
  expect(closureOf(graph, ids.slice(-1), new Set(closureOf(graph, have)))).toEqual(ids.slice(-1));
});

test("sync checks household membership before parsing either request body", async () => {
  const database = await server.freshDatabase();
  const { app, mine, theirs } = await syncHouseholds(database);
  await database.migrator.query("delete from member where user_id = $1", [theirs.scope.account]);
  for (const operation of ["fetch", "push"]) {
    const malformed = (session: string, type = "application/json") =>
      app.request(`/api/v1/sync/${operation}`, {
        method: "POST",
        headers: { Cookie: session, Origin: ORIGIN, "Content-Type": type },
        body: "{",
      });
    expect((await malformed("")).status).toBe(401);
    expect((await malformed(theirs.session)).status).toBe(404);
    expect((await malformed(mine.session, "text/plain")).status).toBe(415);
    const response = await malformed(mine.session);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ type: "https://honestonions.org/problems/malformed-request" });
  }
});

test("scope returns only the current signed-in account and household, never a cacheable reply", async () => {
  const database = await server.freshDatabase();
  const { app, mine, theirs } = await syncHouseholds(database);
  const get = async (session: string) => {
    const response = await app.request(
      `/api/v1/sync/scope?account=${theirs.scope.account}&household=${theirs.scope.household}`,
      {
        headers: { Cookie: session },
      },
    );
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    return response;
  };
  expect((await get("")).status).toBe(401);
  expect(await (await get(mine.session)).json()).toEqual(mine.scope);
  expect(await (await get(theirs.session)).json()).toEqual(theirs.scope);
  await database.migrator.query("delete from member where user_id = $1", [mine.scope.account]);
  expect((await get(mine.session)).status).toBe(404);
});

/** Start a read while only the previous membership is committed. */
async function duringHouseholdMove(
  database: TestDatabase,
  account: string,
  household: string,
  read: () => Response | Promise<Response>,
  whileBlocked?: () => Promise<void>,
) {
  const { response } = await database.db.transaction(async (tx) => {
    await tx.update(schema.member).set({ householdId: household }).where(eq(schema.member.userId, account));
    const response = read();
    const blocked = async () =>
      (
        await database.app.query(
          "select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
        )
      ).rowCount;
    await expect.poll(blocked, { timeout: 5000 }).toBe(1);
    await whileBlocked?.();
    return { response };
  });
  return response;
}

test("scope waits for an in-progress household move before granting offline access", async () => {
  const database = await server.freshDatabase();
  const { app, mine, theirs } = await syncHouseholds(database);
  const response = await duringHouseholdMove(database, mine.scope.account, theirs.scope.household, () =>
    app.request("/api/v1/sync/scope", { headers: { Cookie: mine.session } }),
  );
  expect(await response.json()).toEqual({ account: mine.scope.account, household: theirs.scope.household });
});

test("sign-out while scope waits on membership prevents a stale offline grant", async () => {
  const database = await server.freshDatabase();
  const { app, mine, theirs } = await syncHouseholds(database);
  const response = await duringHouseholdMove(
    database,
    mine.scope.account,
    theirs.scope.household,
    () => app.request("/api/v1/sync/scope", { headers: { Cookie: mine.session } }),
    async () => {
      const signedOut = await app.request("/api/auth/sign-out", {
        method: "POST",
        headers: { Cookie: mine.session, Origin: ORIGIN, "Content-Type": "application/json" },
        body: "{}",
      });
      expect(signedOut.status).toBe(200);
    },
  );
  expect(response.status).toBe(401);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.text()).not.toContain(mine.scope.account);
});

describe("sync push", () => {
  test("stores objects in any order and creates, moves, and refuses refs", async () => {
    const { push, fetched } = await setup();
    const one = version("one");
    const two = version("two", [one.id]);
    expect(await push([two, one], [{ name: "soup", expected: null, target: one.id }])).toEqual({
      refs: [{ name: "soup", status: "moved", seq: 1 }],
    });
    expect(
      await push(
        [],
        [
          { name: "soup", expected: two.id, target: two.id },
          { name: "stew", expected: null, target: `sha-256:${"a".repeat(64)}` },
          { name: "soup", expected: one.id, target: two.id },
        ],
      ),
    ).toEqual({
      refs: [
        { name: "soup", status: "conflict", current: one.id },
        { name: "stew", status: "missing-object" },
        { name: "soup", status: "moved", seq: 2 },
      ],
    });
    expect((await fetched({ have: [] })).refs).toEqual([{ name: "soup", target: two.id, seq: 2 }]);
  });

  test("a wrong id, a body that isn't a Version, or a missing dependency stores nothing", async () => {
    const { post, fetched } = await setup();
    const one = version("one");
    const orphan = version("orphan", [version("never sent").id]);
    const locked = version("locked", [], { use: version("never sent").id });
    for (const [bad, pointer] of [
      [{ id: `sha-256:${"a".repeat(64)}`, body: version("two").body }, "/body/objects/1/id"],
      [{ id: one.id, body: { format: "nope" } }, "/body/objects/1/body/format"],
      [orphan, "/body/objects/1/body"],
      [locked, "/body/objects/1/body"],
    ] as const) {
      const res = await post("push", {
        objects: [one, bad],
        refs: [{ name: "soup", expected: null, target: one.id }],
      });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({
        errors: expect.arrayContaining([{ pointer, code: expect.any(String) }]),
      });
    }
    expect(await fetched({ want: [one.id], have: [] })).toEqual({ refs: [], objects: [], more: false });
  });

  test("a Lock entry no use pins rejects the whole batch even when the child is in it", async () => {
    const { post, fetched } = await setup();
    const child = version("child");
    const bad = version("two", [], { use: child.id });
    const res = await post("push", {
      objects: [bad, child],
      refs: [{ name: "soup", expected: null, target: bad.id }],
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      errors: [{ pointer: "/body/objects/0/body/lock/use", code: "custom" }],
    });
    expect(await fetched({ want: [bad.id, child.id], have: [] })).toEqual({ refs: [], objects: [], more: false });
  });

  test("a dependency the household already holds is enough", async () => {
    const { push, fetched } = await setup();
    const one = version("one");
    const two = version("two", [one.id]);
    await push([one]);
    await push([two]);
    expect(ids(await fetched({ want: [two.id], have: [] }))).toEqual([one.id, two.id]);
  });

  test("needs a session and a known shape", async () => {
    const { post } = await setup();
    expect((await post("push", { objects: [], refs: [] }, "")).status).toBe(401);
    expect((await post("fetch", { have: [] }, "")).status).toBe(401);
    expect((await post("push", { objects: [] })).status).toBe(422);
    expect((await post("fetch", { have: ["nope"] })).status).toBe(422);
    const many = Array.from({ length: SYNC_BATCH + 1 }, (_, i) => version(String(i)));
    expect((await post("push", { objects: many, refs: [] })).status).toBe(422);
  });
});

describe("sync fetch", () => {
  test("a scope requires both the signed-in account and its current household", async () => {
    const { scope, otherScope, post, push, fetched, theirs } = await setup();
    const soup = version("private soup");
    await push([soup], [{ name: "soup", expected: null, target: soup.id }]);
    const request = { have: [], want: [soup.id], scope };
    const page = await post("fetch", request);
    expect(page.status).toBe(200);
    expect(await page.json()).toEqual(await fetched({ have: [] }));
    expect((await post("fetch", request, "")).status).toBe(401);
    expect((await post("fetch", request, theirs)).status).toBe(404);
    for (const mismatch of [
      { ...scope, account: otherScope.account },
      { ...scope, household: otherScope.household },
    ]) {
      const refused = await post("fetch", { ...request, scope: mismatch });
      expect(refused.status).toBe(404);
      expect(await refused.text()).not.toContain(soup.id);
    }
    for (const invalid of [
      null,
      { account: scope.account },
      { household: scope.household },
      { ...scope, household: "home" },
      { ...scope, role: "owner" },
    ]) {
      expect((await post("fetch", { ...request, scope: invalid })).status).toBe(422);
    }
  });

  test("a household move pending during a scoped fetch prevents the old page from being returned", async () => {
    const { database, scope, otherScope, post } = await setup();
    const response = await duringHouseholdMove(database, scope.account, otherScope.household, () =>
      post("fetch", { have: [], scope }),
    );
    expect(response.status).toBe(404);
  });

  test("returns only what `have` doesn't reach, through parents and the Lock, with verifiable bodies", async () => {
    const { push, fetched } = await setup();
    const { child, one, two } = soupHistory();
    await push([two, one, child], [{ name: "soup", expected: null, target: two.id }]);

    const all = await fetched({ have: [] });
    expect(ids(all)).toEqual([one.id, child.id, two.id]);
    for (const object of all.objects) expect(versionId(Version.parse(object.body))).toBe(object.id);
    expect(ids(await fetched({ have: [one.id] }))).toEqual([child.id, two.id]);
    expect(ids(await fetched({ have: [two.id] }))).toEqual([]);
    expect(ids(await fetched({ want: [child.id], have: [`sha-256:${"a".repeat(64)}`] }))).toEqual([child.id]);
  });

  test("a long history arrives in batches, each closed under its dependencies", async () => {
    const { push, fetched } = await setup();
    const chain = [version("0")];
    for (let i = 1; i <= SYNC_BATCH; i++) chain.push(version(String(i), [chain[i - 1]?.id ?? ""]));
    await push(chain.slice(0, SYNC_BATCH));
    await push(chain.slice(SYNC_BATCH), [{ name: "soup", expected: null, target: chain.at(-1)?.id }]);

    const first = await fetched({ have: [] });
    expect(first.more).toBe(true);
    expect(ids(first)).toEqual(chain.slice(0, SYNC_BATCH).map((object) => object.id));
    const second = await fetched({ have: ids(first).slice(-1) });
    expect(second).toMatchObject({ more: false });
    expect(ids(second)).toEqual([chain.at(-1)?.id]);
  });

  test("another household sees none of it", async () => {
    const { push, fetched, theirs } = await setup();
    const one = version("one");
    await push([one], [{ name: "soup", expected: null, target: one.id }]);
    expect(await fetched({ want: [one.id], have: [] }, theirs)).toEqual({ refs: [], objects: [], more: false });
  });
});
