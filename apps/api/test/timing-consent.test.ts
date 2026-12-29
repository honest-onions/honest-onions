import { randomUUID } from "node:crypto";
import { schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { FORMAT, localReferenceId, Version, versionId } from "@honestonions/recipe-schema";
import { eq, sql } from "drizzle-orm";
import { beforeAll, expect, test } from "vitest";
import { createHousehold } from "../src/household.ts";
import { putVersion } from "../src/objects.ts";
import { getTimingConsent, recordCookEvent, setTimingConsent } from "../src/timing-consent.ts";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
  return () => server.stop();
}, 60_000);

const { cookEvents, timingAttributions, memberTiming, householdTiming, member, user } = schema;
type Actor = Parameters<typeof getTimingConsent>[1];
type Event = Parameters<typeof recordCookEvent>[2];

async function setup() {
  const { db, app } = await server.freshDatabase();
  const home = await createHousehold(db, "Home");
  const other = await createHousehold(db, "Other");
  const owner = { userId: "alex", householdId: home };
  const cook = { userId: "sam", householdId: home };
  const neighbor = { userId: "taylor", householdId: other };
  const actors = [owner, cook, neighbor];
  await db
    .insert(user)
    .values(actors.map(({ userId }) => ({ id: userId, name: userId, email: userId + "@example.com" })));
  await db
    .insert(member)
    .values(actors.map((actor) => ({ ...actor, role: actor === cook ? ("cook" as const) : ("owner" as const) })));

  const cookId = randomUUID();
  const task = { start: 0, end: 10, load: 100, resources: ["cook"], range: { min: 10 } };
  const tasks = ["mix", "bake", "rest", "serve"].map((node) => ({ ...task, node, kind: "step" }));
  const timeline = {
    mode: "jit",
    goals: { F: 0, S: 0, O: 0 },
    issues: [],
    tasks: [...tasks, { ...task, node: "wash", kind: "wash", target: "sink" }],
  };
  const run = {
    id: cookId,
    version: "version",
    ref: "recipe",
    params: {},
    choose: {},
    mode: "jit" as const,
    kitchen: "k",
    serveBy: new Date(),
    timeline,
  };
  // Reuse Cook IDs between households to exercise both parts of the key.
  for (const namespaceId of [home, other])
    await withNamespace(db, namespaceId, (tx) => tx.insert(schema.cooks).values({ ...run, namespaceId }));

  const event = (overrides: Partial<Event> = {}): Event => ({
    cookId,
    type: "step-start",
    node: "mix",
    text: null,
    ...overrides,
  });
  const record = (actor: Actor, overrides?: Partial<Event>) => recordCookEvent(db, actor, event(overrides));
  const read = async (actor: Actor) => (await getTimingConsent(db, actor))!;
  const set = async (actor: Actor, scope: "household" | "personal", enabled: boolean) => {
    const expected = (await read(actor))[scope]!.revision;
    const saved = await setTimingConsent(db, actor, { scope, expected, enabled });
    expect(saved).toMatchObject({ ok: true });
  };
  const enroll = async () => {
    await set(owner, "household", true);
    await set(cook, "personal", true);
  };
  const events = () => withNamespace(db, home, (tx) => tx.select().from(cookEvents).orderBy(cookEvents.id));
  const links = (namespaceId = home) => withNamespace(db, namespaceId, (tx) => tx.select().from(timingAttributions));
  async function waitForWriter() {
    const blocked = async () =>
      (
        await app.query(
          "select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
        )
      ).rowCount;
    await expect.poll(blocked, { timeout: 5000 }).toBe(1);
  }
  return {
    db,
    owner,
    cook,
    neighbor,
    home,
    other,
    run,
    event,
    record,
    read,
    set,
    enroll,
    events,
    links,
    waitForWriter,
  };
}

test("no opt-in is implicit, and a household owner can opt in only for themself", async () => {
  const { db, owner, cook, home, read, record, set, events, links } = await setup();
  await record(cook);
  expect(await withNamespace(db, home, (tx) => tx.select().from(householdTiming))).toEqual([]);
  const off = await read(owner);
  expect(off).toMatchObject({ household: { enabled: false }, personal: null });
  const change = { scope: "household", enabled: true, expected: off.household.revision } as const;
  expect(await setTimingConsent(db, cook, change)).toEqual({ ok: false, reason: "forbidden" });
  await set(owner, "household", true);
  await record(owner, { node: "bake" });
  await record(cook, { node: "rest" });
  expect(await links()).toEqual([]);
  const mine = (await read(owner)).personal!;
  expect(await setTimingConsent(db, cook, { scope: "personal", enabled: true, expected: mine.revision })).toEqual({
    ok: false,
    reason: "conflict",
  });
  await set(owner, "personal", true);
  expect((await read(cook)).personal?.enabled).toBe(false);
  await record(cook, { node: "serve" });
  const attributed = await record(owner, { node: "serve", type: "timer-start" });
  expect(attributed).toStrictEqual({ id: expect.any(String), at: expect.any(Date) });
  expect(await links()).toEqual([
    { namespaceId: home, eventId: attributed!.id, memberGrant: (await read(owner)).personal!.revision },
  ]);
  expect(await events()).toHaveLength(5);
  for (const row of await events())
    expect(Object.keys(row).sort()).toEqual(["at", "cookId", "createdAt", "id", "namespaceId", "node", "text", "type"]);
});

test("opt-in requires a boolean and a checked revision, and cannot name a different member", async () => {
  const { db, owner, cook, set, read } = await setup();
  await set(owner, "household", true);
  const mine = (await read(owner)).personal!;
  const change = { scope: "personal", enabled: true, expected: mine.revision };
  for (const fields of [{ enabled: "false" }, { expected: null }, { userId: cook.userId }]) {
    expect(await setTimingConsent(db, owner, { ...change, ...fields })).toEqual({ ok: false, reason: "invalid" });
  }
  expect((await read(owner)).personal).toEqual(mine);
  expect((await read(cook)).personal?.enabled).toBe(false);
});

test("the stored event determines eligibility, and its recorder comes only from the authenticated account", async () => {
  const { db, home, cook, owner, neighbor, event, record, enroll, events, links, read } = await setup();
  await enroll();
  const forged = {
    ...event(),
    userId: owner.userId,
    namespaceId: neighbor.householdId,
    createdAt: new Date(0),
    id: randomUUID(),
  };
  const start = await recordCookEvent(db, cook, forged);
  expect(start?.id).not.toBe(forged.id);
  const done = await record(cook, { type: "step-done" });
  for (const type of ["note", "deviation", "timer-stop"] as const) await record(cook, { type, text: "private text" });
  for (const node of ["wash", "missing", null, ""]) await record(cook, { node });
  await record(cook, { node: "serve", at: new Date(Date.now() + 60_000) });
  const rows = await links();
  expect(rows).toHaveLength(2);
  for (const saved of [start, done])
    expect(rows).toContainEqual({
      namespaceId: home,
      eventId: saved!.id,
      memberGrant: (await read(cook)).personal!.revision,
    });
  expect(await events()).toHaveLength(10);
});

test("a bound L0 op can be timed even without scheduled tasks", async () => {
  const { db, home, cook, run, enroll, record, links } = await setup();
  const version = Version.parse({
    format: FORMAT,
    implementation: {
      id: "syrup",
      maturity: "L0",
      raw_ingredients: ["water", "sugar"],
      produces: [{ port: "out", product: localReferenceId("p", "syrup") }],
      params: {},
      nodes: [{ id: "stir", kind: "op", technique: localReferenceId("t", "step"), text: "Stir." }],
      outputs: { out: { from: "stir" } },
    },
    parents: [],
    lock: {},
  });
  const cookId = randomUUID();
  const id = versionId(version);
  await putVersion(db, home, id, version);
  await withNamespace(db, home, (tx) =>
    tx.insert(schema.cooks).values({
      ...run,
      id: cookId,
      namespaceId: home,
      version: id,
      timeline: { ...run.timeline, tasks: [] },
    }),
  );
  await enroll();
  const saved = await record(cook, { cookId, node: "stir" });
  await record(cook, { cookId, node: "mix" });
  expect(await links()).toMatchObject([{ eventId: saved!.id }]);
});

test("no backfill or restart after early progress, even with a fast client clock or a delayed observation", async () => {
  const { owner, cook, set, record, events, links } = await setup();
  await record(owner, { node: "mix", at: new Date(Date.now() + 60_000) });
  await set(owner, "household", true);
  await record(cook, { node: "bake" });
  await set(cook, "personal", true);
  await record(cook, { node: "rest", at: new Date(0) });
  for (const node of ["mix", "bake", "rest"]) {
    await record(cook, { node, type: "timer-start" });
    await record(cook, { node, type: "step-done" });
  }
  expect(await links()).toEqual([]);
  const next = await record(cook, { node: "serve" });
  expect(await links()).toMatchObject([{ eventId: next!.id }]);
  expect(await events()).toHaveLength(10);
});

test("either withdrawal erases links and preserves events, and household renewal needs fresh choices", async () => {
  const { db, home, owner, cook, read, set, record, enroll, events, links } = await setup();
  await enroll();
  await set(owner, "personal", true);
  const old = (await read(cook)).personal!;
  await record(cook);
  const retained = await record(owner);
  const before = await events();
  await set(cook, "personal", false);
  expect(await links()).toMatchObject([{ eventId: retained!.id }]);
  expect(await events()).toStrictEqual(before);
  const stale = (expected: string) => setTimingConsent(db, cook, { scope: "personal", expected, enabled: true });
  const conflict = { ok: false, reason: "conflict" };
  expect(await stale(old.revision)).toEqual(conflict);
  await record(cook, { node: "bake" });
  await set(cook, "personal", true);
  await record(cook, { node: "mix", type: "step-done" });
  expect(await links()).toHaveLength(1);
  await record(cook, { node: "rest" });
  expect(await links()).toHaveLength(2);

  const stalePersonal = (await read(cook)).personal!;
  const unchanged = await events();
  await set(owner, "household", false);
  expect(await links()).toEqual([]);
  expect(await withNamespace(db, home, (tx) => tx.select().from(memberTiming))).toEqual([]);
  expect(await events()).toStrictEqual(unchanged);
  await set(owner, "household", true);
  expect((await read(owner)).personal?.enabled).toBe(false);
  expect((await read(cook)).personal?.enabled).toBe(false);
  expect(await stale(stalePersonal.revision)).toEqual(conflict);
  await record(cook, { node: "serve" });
  expect(await links()).toEqual([]);
});

test("an off revision is single-use and a stale first opt-in cannot cross a household reset", async () => {
  const { db, owner, cook, set, read } = await setup();
  const first = (await read(owner)).household;
  const change = { scope: "household", enabled: true, expected: first.revision } as const;
  await set(owner, "household", false);
  expect(await setTimingConsent(db, owner, change)).toEqual({ ok: false, reason: "conflict" });
  await set(owner, "household", true);
  const expected = (await read(cook)).personal!.revision;
  await set(owner, "household", false);
  await set(owner, "household", true);
  const personal = { scope: "personal", enabled: true, expected } as const;
  expect(await setTimingConsent(db, cook, personal)).toEqual({ ok: false, reason: "conflict" });
  const renewed = { ...personal, expected: (await read(cook)).personal!.revision };
  expect(await setTimingConsent(db, cook, personal)).toEqual({ ok: false, reason: "conflict" });
  const race = await Promise.all([setTimingConsent(db, cook, renewed), setTimingConsent(db, cook, renewed)]);
  expect(race).toContainEqual({ ok: false, reason: "conflict" });
  expect(race).toContainEqual({ ok: true, revision: expect.any(String) });
});

test("a foreign account or household cannot borrow permission or read another household's attributions", async () => {
  const { db, owner, cook, neighbor, home, other, read, record, set, enroll, links } = await setup();
  await enroll();
  await set(neighbor, "household", true);
  await set(neighbor, "personal", true);
  const grant = (await read(cook)).personal!.revision;
  const stranger = { userId: neighbor.userId, householdId: home };
  expect(await getTimingConsent(db, stranger)).toBeUndefined();
  expect(await setTimingConsent(db, stranger, { scope: "personal", expected: grant, enabled: false })).toBeUndefined();
  expect(await record(stranger)).toBeUndefined();
  expect(await record({ ...owner, householdId: other })).toBeUndefined();
  expect(await record(cook, { cookId: randomUUID() })).toBeUndefined();
  const ours = await record(cook);
  const theirs = await record(neighbor);
  expect(await links()).toMatchObject([{ eventId: ours!.id }]);
  expect(await links(other)).toMatchObject([{ eventId: theirs!.id }]);
  expect(await db.select().from(timingAttributions)).toEqual([]);
  await expect(
    withNamespace(db, other, (tx) =>
      tx.insert(timingAttributions).values({
        namespaceId: home,
        eventId: randomUUID(),
        memberGrant: grant,
      }),
    ),
  ).rejects.toMatchObject({ cause: { code: "42501" } });
  await expect(
    withNamespace(db, home, (tx) =>
      tx.insert(timingAttributions).values({
        namespaceId: home,
        eventId: theirs!.id,
        memberGrant: grant,
      }),
    ),
  ).rejects.toMatchObject({ cause: { code: "42501" } });
  await set(owner, "household", false);
  expect(await links(other)).toMatchObject([{ eventId: theirs!.id }]);
});

test("a role change preserves personal consent, but moving out and back cannot restore it or leak the tenant", async () => {
  const { db, home, other, cook, record, enroll, events, read, links } = await setup();
  await enroll();
  await record(cook);
  const original = await events();
  const held = await read(cook);
  const match = eq(member.userId, cook.userId);
  await db.update(member).set({ role: "owner" }).where(match);
  expect(await read(cook)).toEqual(held);
  expect(await links()).toHaveLength(1);
  await withNamespace(db, other, async (tx) => {
    await tx.update(member).set({ householdId: other }).where(match);
    expect((await tx.execute(sql`select hon_namespace_id() as tenant`)).rows).toEqual([{ tenant: other }]);
  });
  expect(await links()).toEqual([]);
  expect(await getTimingConsent(db, cook)).toBeUndefined();
  expect(await record(cook)).toBeUndefined();
  await db.transaction(async (tx) => {
    await tx.update(member).set({ householdId: home }).where(match);
    expect((await tx.execute(sql`select hon_namespace_id() as tenant`)).rows).toEqual([{ tenant: null }]);
  });
  expect((await read(cook)).personal?.enabled).toBe(false);
  expect(
    await setTimingConsent(db, cook, { scope: "personal", enabled: true, expected: held.personal!.revision }),
  ).toEqual({ ok: false, reason: "conflict" });
  expect(await events()).toStrictEqual(original);
});

test.each(["user", "membership"])("deleting the %s removes only that recorder's attributions", async (kind) => {
  const { db, home, owner, cook, record, set, enroll, events, links } = await setup();
  await enroll();
  await set(owner, "personal", true);
  await record(cook);
  const kept = await record(owner);
  const before = await events();
  if (kind === "user") await db.delete(user).where(eq(user.id, cook.userId));
  else await db.delete(member).where(eq(member.userId, cook.userId));
  expect(await links()).toMatchObject([{ eventId: kept!.id }]);
  expect(await withNamespace(db, home, (tx) => tx.select({ userId: memberTiming.userId }).from(memberTiming))).toEqual([
    { userId: owner.userId },
  ]);
  expect(await events()).toStrictEqual(before);
});

test("the event and its private link roll back together", async () => {
  const { db, home, cook, enroll, event, events, links } = await setup();
  await enroll();
  await expect(
    withNamespace(db, home, async (tx) => {
      await recordCookEvent(tx, cook, event());
      expect(await tx.select().from(timingAttributions)).toHaveLength(1);
      throw new Error("cancel");
    }),
  ).rejects.toThrow("cancel");
  expect(await events()).toEqual([]);
  expect(await links()).toEqual([]);
});

test("withdrawal waits for a pending event, then removes its attribution", async () => {
  const { db, owner, home, cook, event, read, enroll, events, links, waitForWriter } = await setup();
  await enroll();
  const expected = (await read(owner)).household.revision;
  const { pending } = await withNamespace(db, home, async (tx) => {
    await recordCookEvent(tx, cook, event());
    expect(await tx.select().from(timingAttributions)).toHaveLength(1);
    const pending = setTimingConsent(db, owner, { scope: "household", enabled: false, expected });
    await waitForWriter();
    return { pending };
  });
  expect(await pending).toMatchObject({ ok: true });
  expect(await events()).toHaveLength(1);
  expect(await links()).toEqual([]);
});

test("an event waiting for withdrawal records progress without the old grant", async () => {
  const { db, home, cook, record, read, enroll, events, links, waitForWriter } = await setup();
  await enroll();
  const expected = (await read(cook)).personal!.revision;
  const { pending } = await withNamespace(db, home, async (tx) => {
    expect(await setTimingConsent(tx, cook, { scope: "personal", enabled: false, expected })).toMatchObject({
      ok: true,
    });
    const pending = record(cook);
    await waitForWriter();
    return { pending };
  });
  expect(await pending).toBeDefined();
  expect(await events()).toHaveLength(1);
  expect(await links()).toEqual([]);
});

test("a recording blocked behind a membership change rechecks the account before writing anything", async () => {
  const { db, other, cook, record, enroll, events, links, waitForWriter } = await setup();
  await enroll();
  const { pending } = await db.transaction(async (tx) => {
    await tx.update(member).set({ householdId: other }).where(eq(member.userId, cook.userId));
    const pending = record(cook);
    await waitForWriter();
    return { pending };
  });
  expect(await pending).toBeUndefined();
  expect(await events()).toEqual([]);
  expect(await links()).toEqual([]);
});

test("the database refuses an attempt to attach a new grant to an old event", async () => {
  const { db, home, cook, record, enroll, read, links } = await setup();
  const old = await record(cook);
  await enroll();
  const memberGrant = (await read(cook)).personal!.revision;
  await expect(
    withNamespace(db, home, (tx) =>
      tx.insert(timingAttributions).values({ namespaceId: home, eventId: old!.id, memberGrant }),
    ),
  ).rejects.toMatchObject({ cause: { code: "42501" } });
  expect(await links()).toEqual([]);
});

test("a fresh event cannot reference a disabled choice or another household's grant", async () => {
  const { db, owner, neighbor, home, event, read, set, enroll, links } = await setup();
  await enroll();
  await set(neighbor, "household", true);
  await set(neighbor, "personal", true);
  // The restrictive policy requires a live, in-scope grant before FK checks.
  for (const actor of [owner, neighbor]) {
    const memberGrant = (await read(actor)).personal!.revision;
    await expect(
      withNamespace(db, home, async (tx) => {
        const eventId = randomUUID();
        await tx.insert(cookEvents).values({ ...event(), id: eventId, namespaceId: home, at: new Date() });
        await tx.insert(timingAttributions).values({ namespaceId: home, eventId, memberGrant });
      }),
    ).rejects.toMatchObject({ cause: { code: "42501" } });
  }
  expect(await links()).toEqual([]);
});

test("a rejected consent lookup leaves an outer transaction scoped to its original household", async () => {
  const { db, home, other, cook, neighbor, set } = await setup();
  await set(neighbor, "household", true);
  const foreign = { ...cook, householdId: other };
  await withNamespace(db, home, async (tx) => {
    expect(await getTimingConsent(tx, foreign)).toBeUndefined();
    expect((await tx.execute(sql`select hon_namespace_id() as tenant`)).rows).toEqual([{ tenant: home }]);
    expect(await tx.select().from(householdTiming)).toEqual([]);
  });
  await db.transaction(async (tx) => {
    expect(await getTimingConsent(tx, foreign)).toBeUndefined();
    expect((await tx.execute(sql`select hon_namespace_id() as tenant`)).rows).toEqual([{ tenant: null }]);
    expect(await tx.select().from(householdTiming)).toEqual([]);
  });
});

test.each(["personal", "household"])("the database checks the exact %s grant boundary on occurrence", async (later) => {
  const { db, home, cook, event, links } = await setup();
  // Separate the two starts deliberately to exercise each check independently.
  const boundary = sql`'2000-01-01 00:00:00.000001+00'::timestamptz`;
  const earlier = sql`${boundary} - interval '1 microsecond'`;
  const accepted = await withNamespace(db, home, async (tx) => {
    const [permission] = await tx
      .insert(householdTiming)
      .values({
        namespaceId: home,
        since: later === "household" ? boundary : earlier,
      })
      .returning();
    const [choice] = await tx
      .insert(memberTiming)
      .values({
        namespaceId: home,
        householdGrant: permission!.revision,
        userId: cook.userId,
        since: later === "personal" ? boundary : earlier,
      })
      .returning();
    const save = async (at: typeof boundary, node: string) => {
      const eventId = randomUUID();
      await tx.insert(cookEvents).values({ ...event({ node }), id: eventId, namespaceId: home, at });
      return { namespaceId: home, eventId, memberGrant: choice!.revision };
    };
    const before = await save(earlier, "mix");
    await expect(tx.transaction((inner) => inner.insert(timingAttributions).values(before))).rejects.toMatchObject({
      cause: { code: "42501" },
    });
    const onBoundary = await save(boundary, "bake");
    await tx.insert(timingAttributions).values(onBoundary);
    return onBoundary;
  });
  expect(await links()).toEqual([accepted]);
});

test("permission granted later in the same transaction cannot identify earlier progress", async () => {
  const { db, home, owner, cook, event, read, set, events, links } = await setup();
  await set(owner, "household", true);
  const expected = (await read(cook)).personal!.revision;
  await withNamespace(db, home, async (tx) => {
    const first = await recordCookEvent(tx, cook, event());
    const grant = await setTimingConsent(tx, cook, { scope: "personal", enabled: true, expected });
    if (!grant?.ok) throw new Error("personal grant was not saved");
    // The second occurrence is after the grant, but its database creation
    // timestamp is the start of this same, earlier transaction.
    const [second] = await tx
      .insert(cookEvents)
      .values({
        ...event({ node: "bake" }),
        namespaceId: home,
        at: sql`clock_timestamp()`,
      })
      .returning();
    for (const eventId of [first!.id, second!.id]) {
      await expect(
        tx.transaction((inner) =>
          inner.insert(timingAttributions).values({ namespaceId: home, eventId, memberGrant: grant.revision }),
        ),
      ).rejects.toMatchObject({ cause: { code: "42501" } });
    }
  });
  expect(await events()).toHaveLength(2);
  expect(await links()).toEqual([]);
});

test("member settings require an active household grant and membership in that exact household", async () => {
  const { db, home, owner, neighbor, read, set } = await setup();
  const insert = (userId: string, householdGrant: string) =>
    withNamespace(db, home, (tx) =>
      tx.insert(memberTiming).values({ namespaceId: home, userId, householdGrant, since: sql`now()` }),
    );
  const off = (await read(owner)).household;
  await expect(insert(owner.userId, off.revision)).rejects.toMatchObject({
    cause: { code: "23503", constraint: "member_timing_household_fk" },
  });
  await set(owner, "household", true);
  const on = (await read(owner)).household;
  await expect(insert(neighbor.userId, on.revision)).rejects.toMatchObject({
    cause: { code: "23503", constraint: "member_timing_member_fk" },
  });
});
