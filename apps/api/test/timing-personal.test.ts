import { randomUUID } from "node:crypto";
import { schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { FORMAT, Version, localReferenceId, versionId } from "@honestonions/recipe-schema";
import { eq, sql } from "drizzle-orm";
import { beforeAll, expect, test } from "vitest";
import { createHousehold } from "../src/household.ts";
import { putVersion } from "../src/objects.ts";
import { getTimingConsent, recordCookEvent, setTimingConsent, type TimingSession } from "../src/timing-consent.ts";
import { getPersonalStepEstimate } from "../src/timing-personal.ts";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
  return () => server.stop();
}, 60_000);

const { user, session, member, householdTiming, memberTiming, cooks, cookEvents, timingAttributions } = schema;
const stock = localReferenceId("p", "stock");
const whisk = localReferenceId("e", "whisk");
const params = { volume: { kind: "scale", default: "1 L" } };
const op = (id: string, from: string) => ({
  id,
  kind: "op",
  technique: localReferenceId("t", "mix"),
  text: "Stir.",
  in: [from],
  time: { attention: "active", duration: "2 min" },
});
const child = Version.parse({
  format: FORMAT,
  parents: [],
  lock: {},
  implementation: {
    id: "sauce",
    produces: [{ port: "out", product: stock }],
    params,
    equipment: { tool: { type: whisk } },
    nodes: [
      {
        id: "base",
        kind: "choice",
        default: "plain",
        options: {
          plain: { product: stock, qty: "1 L" },
          light: { product: stock, qty: "1/2 L" },
        },
      },
      { ...op("mix", "base"), uses: ["tool"] },
      op("finish", "mix"),
    ],
    outputs: { out: { from: "finish" } },
  },
});
const root = Version.parse({
  format: FORMAT,
  parents: [],
  lock: { batch: versionId(child) },
  implementation: {
    id: "meal",
    produces: [{ port: "out", product: stock }],
    params,
    nodes: [
      { id: "batch", kind: "use", product: stock, qty: "1 L", measured: "after", select: { implementation: "sauce" } },
      op("mix", "batch"),
    ],
    outputs: { out: { from: "mix" } },
  },
});
const version = versionId(root);
const node = "batch/mix";
const task = { node, kind: "step", resources: ["cook", whisk], start: -120, end: 0, load: 100, range: { min: 120 } };
const timeline = {
  mode: "jit",
  goals: { F: 0, S: 0, O: 0 },
  issues: [],
  tasks: [
    task,
    { ...task, node: "batch/finish" },
    { ...task, node: "mix" },
    { ...task, node: "wash", kind: "wash", target: "sink" },
  ],
};
const prior = { seconds: 120, multiplier: 1 };
const single = { seconds: 114, multiplier: 0.95 };
const at = (ms: number) => new Date(Date.UTC(2020, 0, 1) + ms);

async function setup() {
  const { db, app } = await server.freshDatabase();
  const home = await createHousehold(db, "One");
  const other = await createHousehold(db, "Two");
  async function memberOf(
    householdId: string,
    userId: string,
    role: "cook" | "owner",
  ): Promise<TimingSession & { expectedGrant: string }> {
    const sessionId = randomUUID();
    await db.insert(user).values({ id: userId, name: userId, email: userId + "@example.com" });
    await db.insert(member).values({ userId, householdId, role });
    await db
      .insert(session)
      .values({ id: sessionId, userId, token: randomUUID(), expiresAt: sql`now() + interval '1 hour'` });
    const expectedGrant = randomUUID();
    return { householdId, userId, sessionId, expectedGrant };
  }
  const alex = await memberOf(home, "alex", "cook");
  const sam = await memberOf(home, "sam", "owner");
  const pat = await memberOf(other, "pat", "owner");
  // Historical grants make elapsed milliseconds deterministic with no sleeps.
  for (const namespaceId of [home, other]) {
    await putVersion(db, namespaceId, versionId(child), child);
    await putVersion(db, namespaceId, version, root);
    await withNamespace(db, namespaceId, async (tx) => {
      await tx
        .insert(schema.products)
        .values({ namespaceId, id: stock, body: { id: stock, name: "Stock", slug: "stock" } });
      const [household] = await tx
        .insert(householdTiming)
        .values({ namespaceId, since: at(-1000) })
        .returning();
      for (const { householdId, userId, expectedGrant } of [alex, sam, pat])
        if (householdId === namespaceId)
          await tx.insert(memberTiming).values({
            namespaceId,
            userId,
            householdGrant: household!.revision,
            revision: expectedGrant,
            since: at(0),
          });
    });
  }
  const run = async (fields: Partial<typeof cooks.$inferSelect> = {}) => {
    const row = {
      namespaceId: home,
      id: randomUUID(),
      ref: "meal",
      version,
      params: { volume: "2001/1000 L" },
      choose: {},
      mode: "jit" as const,
      kitchen: "k",
      serveBy: at(100_000),
      timeline,
      ...fields,
    };
    await withNamespace(db, row.namespaceId, (tx) => tx.insert(cooks).values(row));
    return row.id;
  };
  const target = await run();
  const request = { cookId: target, node, priorSeconds: 120 };
  const estimate = (actor = alex, fields: Partial<typeof request> = {}) =>
    getPersonalStepEstimate(db, actor, { ...request, ...fields, expectedGrant: actor.expectedGrant });
  const record = (
    cookId: string,
    type: "timer-start" | "step-start" | "step-done" | "note",
    ms: number,
    actor = alex,
    grant: string | null = actor.expectedGrant,
    path = node,
  ) => recordCookEvent(db, actor, { cookId, node: path, type, at: at(ms), text: null }, grant);
  const pair = async (cookId: string, actor = alex, path = node) => {
    await record(cookId, "step-start", 100, actor, actor.expectedGrant, path);
    await record(cookId, "step-done", 90_100, actor, actor.expectedGrant, path);
  };
  return { db, app, home, other, alex, sam, pat, run, target, estimate, record, pair };
}

test("an exact locked sub-recipe step uses the current account's elapsed interval once and returns only the estimate", async () => {
  const { db, home, alex, sam, run, target, estimate, record, pair } = await setup();
  expect(await estimate()).toStrictEqual(prior);
  await pair(target);
  expect(await estimate()).toStrictEqual(prior);
  const id = await run();
  await record(id, "timer-start", 100);
  await record(id, "step-start", 1_000);
  await record(id, "step-done", 90_100);
  await record(id, "step-done", 92_000);
  await record(id, "note", 50, sam, null);
  const state = () =>
    withNamespace(db, home, async (tx) => ({
      cooks: await tx.select().from(cooks).orderBy(cooks.id),
      events: await tx.select().from(cookEvents).orderBy(cookEvents.id),
      links: await tx.select().from(timingAttributions).orderBy(timingAttributions.eventId),
    }));
  const before = await state();
  expect(await estimate(alex)).toStrictEqual(single);
  expect(await estimate(sam)).toStrictEqual(prior);
  expect(await state()).toStrictEqual(before);
});

test("a linked retry cannot claim anonymous or mixed progress, even if that progress arrives late", async () => {
  const { alex, sam, run, estimate, record, pair } = await setup();
  const id = await run();
  await pair(id);
  expect(await estimate()).toStrictEqual(single);
  await record(id, "timer-start", 50, alex, null);
  expect(await estimate()).toStrictEqual(prior);
  const mixed = await run();
  await record(mixed, "step-start", 50, sam);
  await pair(mixed);
  const stale = await run();
  await record(stale, "step-start", 50, alex, randomUUID());
  await pair(stale);
  const before = await run();
  await pair(before);
  await record(before, "step-start", -1);
  const split = await run();
  await record(split, "step-start", 100);
  await record(split, "step-done", 90_100, sam);
  expect(await estimate()).toStrictEqual(prior);
  expect(await estimate(sam)).toStrictEqual(prior);
});

test("ignores other Versions, paths, choices, equipment and exact scales even when display amounts coincide", async () => {
  const { db, home, run, estimate, pair } = await setup();
  const revised = Version.parse({ ...root, parents: [version] });
  await putVersion(db, home, versionId(revised), revised);
  await pair(await run({ version: versionId(revised) }));
  await pair(await run(), undefined, "mix");
  await pair(await run({ choose: { "batch/base": "light" } }));
  await pair(await run({ params: { volume: "1001/500 L" } }));
  await pair(
    await run({ timeline: { ...timeline, tasks: [{ ...task, resources: ["cook", localReferenceId("e", "bowl")] }] } }),
  );
  await pair(await run({ timeline: { ...timeline, tasks: [task, task] } }));
  expect(await estimate()).toStrictEqual(prior);
  expect(await estimate(undefined, { node: "mix" })).toStrictEqual(single);
});

test("a scaled child output can inform private timing only when its quantity is exact", async () => {
  const { db, home, run, estimate, pair } = await setup();
  const mix = { ...op("mix", "base"), uses: ["tool"], out: { supply: { qty: "1 L" } } };
  const sauce = Version.parse({
    ...child,
    implementation: {
      ...child.implementation,
      nodes: [child.implementation.nodes[0], mix, op("finish", "mix.supply")],
    },
  });
  await putVersion(db, home, versionId(sauce), sauce);
  for (const qty of ["2 L", "~2 L"]) {
    const batch = { ...root.implementation.nodes[0], qty };
    const meal = Version.parse({
      ...root,
      lock: { batch: versionId(sauce) },
      implementation: { ...root.implementation, nodes: [batch, op("mix", "batch")] },
    });
    const fields = { version: versionId(meal), params: { volume: "1 L" } };
    await putVersion(db, home, fields.version, meal);
    const path = "batch/finish";
    await pair(await run(fields), undefined, path);
    const cookId = await run(fields);
    expect(await estimate(undefined, { cookId, node: path })).toStrictEqual(qty === "2 L" ? single : undefined);
  }
});

test("unsupported or ambiguous bindings give no estimate", async () => {
  const { run, estimate } = await setup();
  for (const path of ["batch/finish", "wash", "absent"])
    expect(await estimate(undefined, { node: path })).toBeUndefined();
  for (const cookId of [
    randomUUID(),
    await run({ version: "missing" }),
    await run({ params: { volume: "1-2 L" } }),
    await run({ params: { volume: "~2 L" } }),
    await run({ timeline: { ...timeline, tasks: [task, task] } }),
    await run({ timeline: { tasks: [] } }),
  ])
    expect(await estimate(undefined, { cookId })).toBeUndefined();
});

test("the same Cook ids in another household cannot supply a sample or accept a foreign session", async () => {
  const { db, alex, sam, other, pat, target, run, estimate, pair } = await setup();
  const id = await run();
  await run({ id, namespaceId: other });
  await run({ id: target, namespaceId: other });
  await pair(id, pat);
  expect(await estimate(alex)).toStrictEqual(prior);
  expect(await estimate(pat)).toStrictEqual(single);
  expect(await estimate({ ...alex, householdId: other })).toBeUndefined();
  expect(await estimate({ ...alex, sessionId: sam.sessionId })).toBeUndefined();
  expect(await estimate({ ...alex, expectedGrant: sam.expectedGrant })).toBeUndefined();
  expect(await estimate({ ...alex, sessionId: "" })).toBeUndefined();
  await db
    .update(session)
    .set({ expiresAt: at(0) })
    .where(eq(session.id, alex.sessionId));
  expect(await estimate(alex)).toBeUndefined();
  await db.delete(session).where(eq(session.id, pat.sessionId));
  expect(await estimate(pat)).toBeUndefined();
  await db.delete(member).where(eq(member.userId, sam.userId));
  expect(await estimate(sam)).toBeUndefined();
});

test.each(["household", "personal"] as const)(
  "withdrawing %s permission invalidates history through renewal",
  async (scope) => {
    const { db, home, alex, sam, run, estimate, pair } = await setup();
    await pair(await run());
    expect(await estimate()).toStrictEqual(single);
    const change = async (scope: "household" | "personal", enabled: boolean) => {
      const actor = scope === "household" ? sam : alex;
      const expected = (await getTimingConsent(db, actor))![scope]!.revision;
      expect(await setTimingConsent(db, actor, { scope, expected, enabled })).toMatchObject({ ok: true });
    };
    await change(scope, false);
    expect(await estimate()).toBeUndefined();
    if (scope === "household") {
      expect(await withNamespace(db, home, (tx) => tx.select().from(memberTiming))).toEqual([]);
      await change("household", true);
    }
    const off = (await getTimingConsent(db, alex))!.personal!;
    expect(await estimate({ ...alex, expectedGrant: off.revision })).toBeUndefined();
    await change("personal", true);
    const expectedGrant = (await getTimingConsent(db, alex))!.personal!.revision;
    expect(await estimate(alex)).toBeUndefined();
    expect(await estimate({ ...alex, expectedGrant })).toStrictEqual(prior);
    expect(await withNamespace(db, home, (tx) => tx.select().from(timingAttributions))).toEqual([]);
    expect(await withNamespace(db, home, (tx) => tx.select().from(cookEvents))).toHaveLength(2);
  },
);

test("withdrawal during Version loading can finish and invalidates the pending result", async () => {
  const { db, app, alex, run, estimate, pair } = await setup();
  await pair(await run());
  const { pending } = await db.transaction(async (tx) => {
    // Block expansion after its history read and wait for the reader to reach the lock.
    await tx.execute(sql`lock table products in access exclusive mode`);
    const pending = estimate();
    await expect
      .poll(
        async () =>
          (
            await app.query(
              "select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
            )
          ).rowCount,
        { timeout: 5000 },
      )
      .toBe(1);
    expect(
      await setTimingConsent(tx, alex, { scope: "personal", enabled: false, expected: alex.expectedGrant }),
    ).toMatchObject({ ok: true });
    return { pending };
  });
  expect(await pending).toBeUndefined();
});

test("a history limit can never cut away the first observation of a Cook", async () => {
  const { db, home: namespaceId, alex, run, estimate, pair } = await setup();
  const cookId = await run();
  await withNamespace(db, namespaceId, async (tx) => {
    const events = await tx
      .insert(cookEvents)
      .values(
        Array.from({ length: 257 }, (_, i) => ({
          namespaceId,
          cookId,
          node,
          at: at(100 + i * 100),
          type: i === 256 ? ("step-done" as const) : ("step-start" as const),
        })),
      )
      .returning({ id: cookEvents.id });
    await tx
      .insert(timingAttributions)
      .values(events.map(({ id: eventId }) => ({ namespaceId, eventId, memberGrant: alex.expectedGrant })));
  });
  expect(await estimate()).toStrictEqual(prior);
  await pair(await run());
  expect(await estimate()).toStrictEqual(single);
});
