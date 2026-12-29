import { randomUUID } from "node:crypto";
import { schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { eq } from "drizzle-orm";
import { beforeAll, expect, test } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth, createInvite } from "../src/auth.ts";
import { createHousehold } from "../src/household.ts";

const ORIGIN = "http://localhost";
const CONSENT = "/api/v1/household/timing-consent";
const PASSWORD = "only for these test households";
let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
  return () => server.stop();
}, 60_000);

interface Setting {
  enabled: boolean;
  revision: string;
}
interface Consent {
  accountId: string;
  householdId: string;
  binding: string;
  household: Setting;
  personal: Setting | null;
}
const timing = ({ binding, personal }: Consent) => ({ binding, expected: personal?.revision ?? null });

async function setup() {
  const { db, app: pool } = await server.freshDatabase();
  const auth = createAuth({ db, secret: "test-secret-that-is-at-least-32-characters", baseURL: ORIGIN });
  const app = createApp({ logger: { error: () => undefined }, auth, db });
  const home = await createHousehold(db, "Home");
  const cookId = randomUUID();
  const cookPath = `/api/v1/cooks/${cookId}`;
  const serveBy = new Date();
  const task = { start: 0, end: 10, load: 100, resources: ["cook"], range: { min: 10 } };
  await withNamespace(db, home, (tx) =>
    tx.insert(schema.cooks).values({
      id: cookId,
      namespaceId: home,
      ref: "recipe",
      version: "version",
      params: {},
      choose: {},
      mode: "jit",
      kitchen: "k",
      serveBy,
      timeline: {
        mode: "jit",
        lexicon: "v1",
        stations: true,
        goals: { F: 0, S: 0, O: 0 },
        issues: [],
        tasks: ["mix", "bake", "rest", "serve", "portion"].map((node) => ({ ...task, node, kind: "step" })),
      },
    }),
  );
  const call = (cookie: string, path: string, method = "GET", body?: unknown) =>
    app.request(path, {
      method,
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const signIn = async (name: string, invite?: string) => {
    const res = await call("", invite ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email", "POST", {
      name,
      email: name + "@example.com",
      password: PASSWORD,
      invite,
    });
    expect(res.status).toBe(200);
    return res.headers
      .getSetCookie()
      .map((part) => part.split(";")[0])
      .join("; ");
  };
  const join = async (name: string, role: "owner" | "cook", householdId = home) =>
    signIn(name, await createInvite(db, { expiresAt: new Date(Date.now() + 3_600_000), householdId, role }));
  const owner = await join("alex", "owner");
  const read = async (cookie: string) => {
    const res = await call(cookie, CONSENT);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    return (await res.json()) as Consent;
  };
  const save = (cookie: string, body: unknown) => call(cookie, CONSENT, "PUT", body);
  const set = async (cookie: string, scope: "household" | "personal", enabled: boolean) => {
    const settings = await read(cookie);
    const res = await save(cookie, { scope, enabled, binding: settings.binding, expected: settings[scope]!.revision });
    expect(res.status).toBe(200);
    const current = await read(cookie);
    expect(await res.json()).toEqual({ revision: current[scope]!.revision });
    expect(current[scope]?.enabled).toBe(enabled);
    return current;
  };
  const event = (cookie: string, fields: object) =>
    call(cookie, cookPath + "/events", "POST", { type: "step-start", node: "mix", ...fields });
  const links = () => withNamespace(db, home, (tx) => tx.select().from(schema.timingAttributions));
  const events = () =>
    withNamespace(db, home, (tx) => tx.select().from(schema.cookEvents).orderBy(schema.cookEvents.id));
  return { db, pool, home, owner, call, signIn, join, read, save, set, event, links, events, cookPath, serveBy };
}

test("consent requires a session and membership, and each member sees only their own choice", async () => {
  const { db, home, owner, call, join, read, save, set } = await setup();
  const cook = await join("sam", "cook");
  const other = await join("pat", "owner", await createHousehold(db, "Next door"));
  const initial = await read(owner);
  const mine = (await (await call(owner, "/api/v1/me")).json()) as { id: string };
  expect(initial).toEqual({
    accountId: mine.id,
    householdId: home,
    binding: expect.any(String),
    household: { enabled: false, revision: expect.any(String) },
    personal: null,
  });
  const enable = { scope: "household", enabled: true, expected: initial.household.revision };
  expect((await call("", CONSENT)).status).toBe(401);
  expect((await save("", { ...enable, binding: initial.binding })).status).toBe(401);
  expect((await save(cook, { ...enable, binding: (await read(cook)).binding })).status).toBe(403);
  expect((await save(other, { ...enable, binding: (await read(other)).binding })).status).toBe(409);
  const granted = await set(owner, "household", true);
  expect(granted.personal?.enabled).toBe(false);
  const before = await read(cook);
  expect(before.household).toEqual(granted.household);
  expect(before.personal?.enabled).toBe(false);
  const optedIn = await set(owner, "personal", true);
  expect(await read(cook)).toEqual(before);
  expect((await read(other)).household.enabled).toBe(false);
  const roster = await (await call(cook, "/api/v1/household")).text();
  expect(roster).not.toContain(optedIn.personal!.revision);
  expect(roster).not.toContain(optedIn.binding);
  await db.delete(schema.member).where(eq(schema.member.userId, before.accountId));
  expect((await call(cook, CONSENT)).status).toBe(404);
  expect((await save(cook, { ...enable, binding: before.binding })).status).toBe(404);
});

test("a change needs a strict boolean, its own current revision and the same session", async () => {
  const { owner, join, read, save, set, signIn } = await setup();
  const cook = await join("sam", "cook");
  const secondLogin = await signIn("alex");
  const current = await set(owner, "household", true);
  const change = { scope: "personal", enabled: true, ...timing(current) };
  for (const invalid of [
    { enabled: "false" },
    { expected: null },
    { binding: undefined },
    { scope: "other" },
    { userId: (await read(cook)).accountId },
    { householdId: current.householdId },
  ])
    expect((await save(owner, { ...change, ...invalid })).status).toBe(422);
  expect((await save(secondLogin, change)).status).toBe(409);
  expect((await save(cook, { ...change, binding: (await read(cook)).binding })).status).toBe(409);
  expect(await read(owner)).toEqual(current);
  await set(owner, "personal", false);
  expect((await save(owner, change)).status).toBe(409);
  expect((await read(owner)).personal?.enabled).toBe(false);
});

test("event timing is optional but must include both binding and expected when supplied", async () => {
  const { owner, set, event, events, links } = await setup();
  await set(owner, "household", true);
  const { binding } = await set(owner, "personal", true);

  const missingRevision = await event(owner, { timing: { binding } });
  expect(missingRevision.status).toBe(422);
  expect(await missingRevision.json()).toMatchObject({ errors: [{ pointer: "/body/timing/expected" }] });
  const missingBinding = await event(owner, { timing: { expected: null } });
  expect(missingBinding.status).toBe(422);
  expect(await missingBinding.json()).toMatchObject({ errors: [{ pointer: "/body/timing/binding" }] });
  expect(await events()).toEqual([]);

  expect((await event(owner, { timing: { binding, expected: null } })).status).toBe(201);
  expect((await event(owner, { node: "bake" })).status).toBe(201);
  expect(await events()).toHaveLength(2);
  expect(await links()).toEqual([]);
});

test("invalid event dates and text leave Cook progress and timing attribution intact", async () => {
  const { owner, set, event, events, links } = await setup();
  await set(owner, "household", true);
  const grant = timing(await set(owner, "personal", true));
  expect((await event(owner, { node: "bake", timing: grant })).status).toBe(201);
  const progress = await events();
  const attribution = await links();
  expect(attribution).toHaveLength(1);

  const yearZero = { at: "0000-12-31T23:59:59.999Z" };
  expect((await event("", yearZero)).status).toBe(401);
  const invalid = [
    ["at", yearZero],
    ["text", { type: "note", node: undefined, text: "Use\u0000less salt" }],
    ["text", { type: "deviation", text: "More\u0000pepper" }],
    ["text", { type: "step-start", text: "Mix\u0000slowly" }],
    ["text", { type: "note", text: "\ud800" }],
    ["text", { type: "timer-start", text: "\udfff" }],
  ] as const;
  for (const [field, fields] of invalid) {
    for (const supplied of [undefined, grant]) {
      const res = await event(owner, { ...fields, timing: supplied });
      const label = JSON.stringify(fields) + (supplied ? " with timing" : " without timing");
      expect.soft(res.status, label).toBe(422);
      expect.soft(await res.json()).toMatchObject({ errors: [{ pointer: "/body/" + field, code: "custom" }] });
    }
  }
  expect(await events()).toEqual(progress);
  expect(await links()).toEqual(attribution);
});

test("Cook events preserve Unicode text and millisecond timestamps from year 0001 through 9999", async () => {
  const { owner, event, call, cookPath } = await setup();
  const text = "  Cre\u0300me 🍐\n";
  const times = [
    "0001-01-01T00:00:00.000Z",
    "0013-12-31T23:59:59.123Z",
    "1969-12-31T23:59:59.999Z",
    "9999-12-31T23:59:59.999Z",
  ];
  for (const at of times) {
    const res = await event(owner, { type: "note", text, at });
    expect.soft(res.status, at).toBe(201);
    expect.soft(await res.json()).toMatchObject({ at });
  }
  const view = await call(owner, cookPath);
  expect(view.status).toBe(200);
  expect(await view.json()).toMatchObject({ events: times.map((at) => ({ text, at })) });
});

test("eligible events need a matching personal choice, and withdrawing it leaves Cook progress intact", async () => {
  const { owner, join, read, set, call, event, links, events, cookPath, serveBy } = await setup();
  const cook = await join("sam", "cook");
  expect((await event(cook, { timing: timing(await read(cook)) })).status).toBe(201);
  await set(owner, "household", true);
  const off = await read(cook);
  expect((await event(cook, { node: "bake", timing: timing(off) })).status).toBe(201);
  const on = await set(cook, "personal", true);
  for (const fields of [
    { node: "mix", type: "step-done", timing: timing(on) },
    { node: "bake", type: "timer-start", timing: timing(on) },
    { node: "rest" },
    { node: "rest", timing: timing(off) },
    { node: "rest", timing: timing(on), at: "2000-01-01T00:00:00.000Z" },
  ])
    expect((await event(cook, fields)).status).toBe(201);
  expect(await links()).toEqual([]);
  const saved = await event(cook, { node: "serve", timing: timing(on) });
  expect(saved.status).toBe(201);
  const response = (await saved.json()) as { id: string; at: string };
  expect(response).toEqual({ id: expect.any(String), at: expect.any(String) });
  expect(await links()).toEqual([
    { namespaceId: on.householdId, eventId: response.id, memberGrant: on.personal!.revision },
  ]);
  const view = (await (await call(owner, cookPath)).json()) as { events: unknown[] };
  expect(view.events).toContainEqual({ ...response, type: "step-start", node: "serve", text: null });
  expect(JSON.stringify(view)).not.toContain(on.accountId);
  expect(JSON.stringify(view)).not.toContain(on.personal!.revision);
  expect(JSON.stringify(view)).not.toContain(on.binding);
  const before = await events();
  await set(cook, "personal", false);
  expect(await links()).toEqual([]);
  expect(await events()).toEqual(before);
  await set(cook, "personal", true);
  // The new node has no pre-grant progress to disqualify it. Only the
  // old personal revision prevents attribution to the renewed grant.
  expect((await event(cook, { node: "portion", timing: timing(on) })).status).toBe(201);
  expect(await links()).toEqual([]);
  const late = await call(cook, cookPath + "/serve-time", "PUT", {
    expected: serveBy.toISOString(),
    serveBy: new Date(serveBy.getTime() + 60_000).toISOString(),
  });
  expect(late.status).toBe(409);
});

test("an event cannot borrow another member's identity or personal grant", async () => {
  const { owner, join, set, event, links, events } = await setup();
  const cook = await join("sam", "cook");
  await set(owner, "household", true);
  const mine = await set(cook, "personal", true);
  const theirs = await set(owner, "personal", true);

  // As for all legacy event bodies, unknown top-level fields are stripped.
  const spoof = { userId: theirs.accountId, memberGrant: theirs.personal!.revision, id: randomUUID() };
  const saved = await event(cook, { ...spoof, timing: timing(mine) });
  expect(saved.status).toBe(201);
  const { id } = (await saved.json()) as { id: string };
  expect(id).not.toBe(spoof.id);
  const borrowed = { binding: mine.binding, expected: theirs.personal!.revision };
  expect((await event(cook, { ...spoof, node: "rest", timing: borrowed })).status).toBe(201);
  expect((await event(cook, { ...spoof, node: "bake" })).status).toBe(201);
  expect(await events()).toHaveLength(3);
  expect(await links()).toEqual([{ namespaceId: mine.householdId, eventId: id, memberGrant: mine.personal!.revision }]);
});

test("an owner can clear the household without exposing or restoring anyone's personal opt-in", async () => {
  const { owner, join, read, set, save, event, links, events } = await setup();
  const cook = await join("sam", "cook");
  await set(owner, "household", true);
  const first = await set(cook, "personal", true);
  const second = await set(owner, "personal", true);
  expect((await event(cook, { timing: timing(first) })).status).toBe(201);
  expect((await event(owner, { timing: timing(second) })).status).toBe(201);
  expect(await links()).toHaveLength(2);
  const before = await events();
  await set(owner, "household", false);
  expect(await links()).toEqual([]);
  expect(await events()).toEqual(before);
  expect((await read(cook)).personal).toBeNull();
  await set(owner, "household", true);
  expect((await save(cook, { scope: "personal", enabled: true, ...timing(first) })).status).toBe(409);
  expect((await read(cook)).personal?.enabled).toBe(false);
  expect((await read(owner)).personal?.enabled).toBe(false);
});

test("an event prepared before an account, household or session switch cannot write under the new identity", async () => {
  const { db, owner, join, read, signIn, set, save, event, links, events } = await setup();
  const cook = await join("sam", "owner");
  await set(owner, "household", true);
  const initial = await set(owner, "personal", true);
  const other = await set(cook, "personal", true);
  const stale = { scope: "household", enabled: false, binding: initial.binding, expected: initial.household.revision };
  expect((await save(cook, stale)).status).toBe(409);
  expect((await event(cook, { timing: timing(initial) })).status).toBe(409);
  expect((await event(await signIn("alex"), { timing: timing(initial) })).status).toBe(409);
  expect((await event(owner, { timing: { ...timing(initial), userId: other.accountId } })).status).toBe(422);
  expect((await event(owner, { node: "unknown", timing: timing(initial) })).status).toBe(422);
  const next = await createHousehold(db, "Next");
  await db.update(schema.member).set({ householdId: next }).where(eq(schema.member.userId, initial.accountId));
  expect((await read(owner)).binding).not.toBe(initial.binding);
  expect((await save(owner, stale)).status).toBe(409);
  expect((await event(owner, { timing: timing(initial) })).status).toBe(409);
  expect(await events()).toEqual([]);
  expect(await links()).toEqual([]);
});

test.each(["choice", "event"])("a pending %s cannot commit after the caller has signed out", async (operation) => {
  const { db, pool, home, owner, call, set, signIn, read, save, event, links, events } = await setup();
  const permitted = await set(owner, "household", true);
  const current = operation === "event" ? await set(owner, "personal", true) : permitted;
  const { pending } = await withNamespace(db, home, async (tx) => {
    // Hold the request at the household lock, after normal authentication.
    await tx.select().from(schema.household).where(eq(schema.household.namespaceId, home)).for("update");
    const pending =
      operation === "event"
        ? event(owner, { timing: timing(current) })
        : save(owner, { scope: "personal", enabled: true, ...timing(current) });
    const waiting = async () =>
      (
        await pool.query(
          "select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
        )
      ).rowCount;
    await expect.poll(waiting, { timeout: 5000 }).toBe(1);
    expect((await call(owner, "/api/auth/sign-out", "POST", {})).status).toBe(200);
    return { pending };
  });
  expect((await pending).status).toBe(404);
  expect((await read(await signIn("alex"))).personal).toEqual(current.personal);
  expect(await events()).toEqual([]);
  expect(await links()).toEqual([]);
});

test("sessions that expire while locked cannot grant offline access or change timing consent", async () => {
  const { db, pool, owner, call, join, signIn, read, save } = await setup();
  const other = await join("sam", "owner", await createHousehold(db, "Next door"));
  const current = await read(owner);
  const locker = await pool.connect();
  let pending;
  try {
    pending = await db.transaction(async (tx) => {
      // Finish normal authentication before shortening the sessions. Otherwise
      // the middleware could renew them or reject them before either route runs.
      await tx.select({ id: schema.member.userId }).from(schema.member).for("update");
      const scope = call(other, "/api/v1/sync/scope");
      const choice = save(owner, {
        scope: "household",
        enabled: true,
        binding: current.binding,
        expected: current.household.revision,
      });
      const waiting = async () =>
        (
          await pool.query(
            "select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
          )
        ).rowCount;
      await expect.poll(waiting, { timeout: 5000 }).toBe(2);
      await locker.query("update session set expires_at = clock_timestamp() + interval '2 seconds'");
      await locker.query("begin");
      await locker.query("delete from session");
      return { scope, choice };
    });

    // Confirm both requests are now waiting on the delete. Rolling it back
    // restores the same rows, so only expiry can invalidate these sessions.
    const blocked = async () =>
      (
        await locker.query(
          "select pid from pg_stat_activity where datname = current_database() and pg_backend_pid() = any(pg_blocking_pids(pid))",
        )
      ).rowCount;
    await expect.poll(blocked, { timeout: 5000 }).toBe(2);
    const expired = async () =>
      (await pool.query("select id from session where expires_at <= clock_timestamp()")).rowCount;
    await expect.poll(expired, { timeout: 5000 }).toBe(2);
  } finally {
    await locker.query("rollback");
    locker.release();
  }
  expect([(await pending.scope).status, (await pending.choice).status]).toEqual([401, 404]);
  expect((await read(await signIn("alex"))).household).toEqual(current.household);
});
